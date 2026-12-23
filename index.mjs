import { readFileSync, existsSync } from 'node:fs'
import { join, isAbsolute, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { IncidentStore } from './lib/store.mjs'
import { policy, webhook, InputError } from './lib/domain.mjs'
import { VmiBridge } from './lib/bridge.mjs'

const home = process.env.AGH_HOME || join(homedir(), '.agh')
const here = dirname(fileURLToPath(import.meta.url))

// Parameters use TypeBox-tagged schemas (TypeBox.Kind) so the host can interpret them.
const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')
const obj = (properties, required = []) => ({ [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false })
const str = (maxLength = 4096) => ({ [Kind]: 'String', type: 'string', minLength: 1, maxLength })
const opt = schema => ({ ...schema, [Optional]: 'Optional' })
const int = (minimum, maximum, fallback) => ({ [Kind]: 'Integer', type: 'integer', minimum, maximum, default: fallback })
const bool = fallback => ({ [Kind]: 'Boolean', type: 'boolean', default: fallback })
const oneOf = (...values) => ({ [Kind]: 'Union', anyOf: values.map(value => ({ [Kind]: 'Literal', const: value, type: 'string' })) })
// Alertmanager batches are arbitrary nested JSON. TypeBox object checks require an explicit
// `properties` map even when extra keys are allowed; accepting a JSON string as well makes
// callers that stringify the batch reach the same domain validation instead of failing early.
const payload = {
  [Kind]: 'Union',
  anyOf: [
    { [Kind]: 'Object', type: 'object', properties: {}, required: [], additionalProperties: true, description: 'Raw Alertmanager webhook body (version "4").' },
    { [Kind]: 'String', type: 'string', minLength: 2, maxLength: 1048576, description: 'Raw Alertmanager webhook body as a JSON string (version "4").' },
  ],
}

export function resolveConfig(config = {}) {
  const value = { stateDir: join(home, 'alertmanager', 'state'), policyFile: join(home, 'alertmanager', 'policy.json'), ...(config || {}) }
  for (const key of ['stateDir', 'policyFile']) {
    if (!isAbsolute(String(value[key] ?? ''))) throw new Error(key + ' must be an absolute path')
  }
  return value
}

const text = value => ({ content: [{ type: 'text', text: value }] })
const failure = value => ({ content: [{ type: 'text', text: value }], isError: true })
const message = error => {
  if (error instanceof InputError || error instanceof Error) return String(error.message).slice(0, 500)
  return 'Operation failed'
}

function loadPolicy(file) {
  // First-run demo default: the bundled example policy is observe-only and routes only the
  // synthetic example service, so it can never send messages. Live use still needs a real file.
  if (!existsSync(file)) return policy(JSON.parse(readFileSync(join(here, 'policy.example.json'), 'utf8')))
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    throw new InputError(`Policy file is not valid JSON: ${file}`)
  }
  return policy(raw)
}

function optionalPolicy(file) {
  try {
    return loadPolicy(file)
  } catch {
    return null
  }
}

const policySource = file => (existsSync(file) ? 'file' : 'bundled-example')

const dbFile = config => join(config.stateDir, 'incidents.sqlite')

function openStore(config) {
  const file = dbFile(config)
  const fresh = !existsSync(file)
  const store = new IncidentStore(file)
  return { store, fresh }
}

// Read-only path: never create state, never rewrite in-flight actions.
function readStore(config) {
  const file = dbFile(config)
  return existsSync(file) ? new IncidentStore(file, undefined, { recover: false }) : null
}

function summarize(incident) {
  const plan = incident.plan
  return {
    id: incident.id,
    status: incident.status,
    mode: incident.mode,
    groupId: incident.groupId,
    createdAt: incident.createdAt,
    updatedAt: incident.updatedAt,
    plan: {
      externalKey: plan.externalKey,
      routeId: plan.routeId,
      service: plan.service,
      cluster: plan.cluster,
      severity: plan.severity,
      alertname: plan.alertname,
      summary: plan.summary,
      ownerId: plan.ownerId,
      memberCount: plan.memberIds?.length ?? 0,
      name: plan.name,
    },
    actions: incident.actions,
  }
}

function unconfigured(config, extra = '') {
  return (
    `No incident state at ${dbFile(config)}. ` +
    'Intake is inactive until alertmanager_ingest accepts a webhook batch. ' +
    `The bundled observe-only example policy is used until you create ${config.policyFile}. ` +
    extra
  )
}

export const main = {
  name: 'alertmanager',
  apply(ctx, config) {
    const settings = resolveConfig(config)

    ctx.tools.register({
      name: 'alertmanager_ingest',
      description:
        'Validate one Alertmanager v4 webhook batch and durably record alert occurrences, incident plans and pending delivery actions. ' +
        'Rejects truncated groups, malformed timestamps and unconfigured routes. Never sends messages.',
      parameters: obj({ payload }, ['payload']),
      meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false, replay: 'idempotent', discoveryGroup: 'Alertmanager' },
      async execute(args) {
        try {
          const rules = loadPolicy(settings.policyFile)
          let body = args?.payload
          if (typeof body === 'string') {
            try {
              body = JSON.parse(body)
            } catch {
              return failure('payload must be an Alertmanager webhook JSON object or its JSON string form.')
            }
          }
          const batch = webhook(body)
          const { store } = openStore(settings)
          try {
            const result = store.ingest(batch, rules)
            return text(
              JSON.stringify({
                mode: rules.mode,
                policy: policySource(settings.policyFile),
                accepted: result.accepted,
                duplicate: result.duplicate,
                filtered: result.filtered,
                incidents: result.incidents,
                next:
                  rules.mode === 'live'
                    ? 'Live incidents queue outbound actions; review them with alertmanager_incidents before alertmanager_dispatch.'
                    : 'Observe mode: plans only, no outbound work was queued.',
              }),
            )
          } finally {
            store.close()
          }
        } catch (error) {
          return failure(message(error))
        }
      },
    })

    ctx.tools.register({
      name: 'alertmanager_incidents',
      description:
        'Read recorded Alertmanager incident plans and durable delivery state. Read-only; cannot create groups or send messages.',
      parameters: obj({
        status: opt(oneOf('firing', 'resolved')),
        limit: opt(int(1, 100, 20)),
      }),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false, replay: 'safe', discoveryGroup: 'Alertmanager' },
      async execute(args) {
        try {
          const limit = Number.isInteger(args?.limit) ? Math.min(100, Math.max(1, args.limit)) : 20
          const rules = optionalPolicy(settings.policyFile)
          const store = readStore(settings)
          if (!store) return text(unconfigured(settings))
          try {
            const items = store
              .list()
              .filter(incident => !args?.status || incident.status === args.status)
              .slice(0, limit)
              .map(summarize)
            return text(
              JSON.stringify({
                mode: rules?.mode ?? 'unconfigured',
                policy: policySource(settings.policyFile),
                policyFile: settings.policyFile,
                count: items.length,
                routes: rules?.routes.map(route => route.id) ?? [],
                items,
              }),
            )
          } finally {
            store.close()
          }
        } catch (error) {
          return failure(message(error))
        }
      },
    })

    ctx.tools.register({
      name: 'alertmanager_incident',
      description: 'Read one Alertmanager incident with its recorded alert events and delivery actions. Read-only.',
      parameters: obj({ id: str(64) }, ['id']),
      meta: { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false, replay: 'safe', discoveryGroup: 'Alertmanager' },
      async execute(args) {
        try {
          const id = String(args?.id ?? '').trim()
          if (!id) return text('Provide the incident id returned by alertmanager_incidents or alertmanager_ingest.')
          const store = readStore(settings)
          if (!store) return text(unconfigured(settings))
          try {
            const incident = store.incident(id)
            if (!incident) return text(`No incident ${id} is recorded in ${dbFile(settings)}.`)
            return text(JSON.stringify({ ...summarize(incident), events: store.events(id).slice(-50) }))
          } finally {
            store.close()
          }
        } catch (error) {
          return failure(message(error))
        }
      },
    })

    ctx.tools.register({
      name: 'alertmanager_dispatch',
      description:
        'Send at most one queued incident message through the configured authenticated group bridge. ' +
        'Requires policy mode "live", a revalidated route and the bridge idempotency contract. Irreversible external side effect.',
      parameters: obj({
        confirm: { [Kind]: 'Boolean', type: 'boolean', default: false, description: 'Must be true to allow the external message.' },
      }),
      meta: {
        isReadOnly: false,
        isDestructive: true,
        isConcurrencySafe: false,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'always',
        discoveryGroup: 'Alertmanager',
      },
      async execute(args) {
        try {
          if (args?.confirm !== true) return failure('Refused: pass confirm: true to send a queued external message.')
          const rules = loadPolicy(settings.policyFile)
          if (rules.mode !== 'live') return failure(`Refused: policy mode is "${rules.mode}". Only live execution can send messages.`)
          if (!rules.bridge) return failure('Refused: live mode requires a bridge object with https url and absolute tokenFile.')
          const { store } = openStore(settings)
          try {
            const candidate = store.pendingAction()
            if (!candidate) return text('No pending live action to dispatch.')
            const handled = await store.executeNext(new VmiBridge(rules.bridge), rules)
            if (!handled) return text('No pending live action to dispatch.')
            const incident = store.incident(candidate.incident_id)
            const action = incident?.actions.find(entry => entry.id === candidate.id)
            return text(
              JSON.stringify({
                incidentId: candidate.incident_id,
                groupId: incident?.groupId ?? null,
                action: action ?? { id: candidate.id, phase: candidate.phase, state: 'unknown' },
                note: 'One action is attempted per call; transient failures stay pending with backoff.',
              }),
            )
          } finally {
            store.close()
          }
        } catch (error) {
          return failure(message(error))
        }
      },
    })

    ctx.skills.register({
      name: 'alertmanager-incident-runbook',
      description: 'Use when triaging Alertmanager alert batches, incident plans or group delivery state in this workspace.',
      body: readFileSync(join(here, 'SKILL.md'), 'utf8'),
    })
  },
}
