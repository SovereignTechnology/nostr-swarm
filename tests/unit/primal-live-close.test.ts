import { setImmediate as flush } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type WebSocket from 'ws'
import type { LiveVerbHandler, VerbContext } from '../../src/primal-shim/handler.js'
import { Session } from '../../src/primal-shim/session.js'
import { encodeDirectMsgCount } from '../../src/primal-shim/synth.js'
import type { RelayClient } from '../../src/primal-shim/upstream.js'
import { directmsgCount } from '../../src/primal-shim/verbs/dms.js'
import { notificationCounts } from '../../src/primal-shim/verbs/notifications.js'
import type { NostrEvent, NostrFilter } from '../../src/util/types.js'

const ALICE = 'a'.repeat(64)
const BOB = 'b'.repeat(64)
const SENDER = 'c'.repeat(64)

const sessions: Session[] = []

afterEach(() => {
	for (const session of sessions.splice(0)) session.close()
})

function makeSession(): { session: Session; events: () => unknown[][] } {
	const sent: unknown[][] = []
	const socket = {
		readyState: 1,
		OPEN: 1,
		send: (data: string) => {
			sent.push(JSON.parse(data))
		},
		close: () => {},
	} as unknown as WebSocket
	const session = new Session(socket)
	sessions.push(session)
	return { session, events: () => sent.filter((msg) => msg[0] === 'EVENT') }
}

function dm(id: string, recipient: string): NostrEvent {
	return {
		id: id.repeat(64),
		pubkey: SENDER,
		created_at: Math.floor(Date.now() / 1000),
		kind: 4,
		tags: [['p', recipient]],
		content: '',
		sig: '0'.repeat(128),
	}
}

/** Relay stub: fetches concerning ALICE stay pending until release(), others resolve at once */
function makeHeldRelay(inbound: Record<string, NostrEvent[]> = {}) {
	let release = () => {}
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const fetch = vi.fn(async ([filter]: NostrFilter[]) => {
		const recipient = filter?.['#p']?.[0]
		if (recipient === ALICE || filter?.authors?.includes(ALICE)) await held
		return recipient ? (inbound[recipient] ?? []) : []
	})
	const ctx = {
		relay: { fetch, subscribeLive: () => () => {} } as unknown as RelayClient,
		seen: { get: () => 0, set: async () => {} },
		dmRead: { get: () => 0, set: async () => {} },
	} as unknown as VerbContext
	return { ctx, fetch, release: () => release() }
}

async function expectNoEventAfterCancel(verb: LiveVerbHandler): Promise<void> {
	const { session, events } = makeSession()
	const { ctx, fetch, release } = makeHeldRelay()
	await verb({ pubkey: ALICE }, ctx, session, 'badge')
	expect(fetch).toHaveBeenCalled()

	session.cancel('badge')
	release()
	await flush()
	expect(events()).toEqual([])
}

describe('live badge counts still computing when their subscription ends', () => {
	it('notification_counts sends no EVENT after the subscription is cancelled', async () => {
		await expectNoEventAfterCancel(notificationCounts)
	})

	it('directmsg_count sends no EVENT after the subscription is cancelled', async () => {
		await expectNoEventAfterCancel(directmsgCount)
	})

	it("sends only the second pubkey's count when the subId is reused", async () => {
		const { session, events } = makeSession()
		const { ctx, release } = makeHeldRelay({
			[ALICE]: [dm('1', ALICE), dm('2', ALICE)],
			[BOB]: [dm('3', BOB)],
		})
		session.beginRequest('badge')
		await directmsgCount({ pubkey: ALICE }, ctx, session, 'badge')
		session.beginRequest('badge')
		await directmsgCount({ pubkey: BOB }, ctx, session, 'badge')
		await flush()

		release()
		await flush()
		expect(events()).toEqual([['EVENT', 'badge', encodeDirectMsgCount(1)]])
	})
})
