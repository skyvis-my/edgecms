import { describe, expect, it, vi } from 'bun:test'
import {
  EDGECMS_PREVIEW_MESSAGE_TYPE,
  EDGECMS_PREVIEW_READY_TYPE,
  listenToDraftPreview,
  sendDraftPreviewUpdate,
  sendPreviewReadyNotification,
} from '../preview'

const LOCAL_ORIGIN = 'http://localhost'

type MockWindow = {
  addEventListener: (type: string, listener: (event: MessageEvent) => void) => void
  removeEventListener: (type: string, listener: (event: MessageEvent) => void) => void
  postMessage: (message: unknown, targetOrigin: string) => void
  parent: { postMessage: (message: unknown, targetOrigin: string) => void }
}

/**
 * Installs a window double whose `parent` records the READY handshake, so a test can
 * assert which targetOrigin the bridge actually used instead of only that it sent.
 */
function installMockWindow(): {
  win: MockWindow
  parentPostMessage: ReturnType<typeof vi.fn>
  handlers: () => ((event: MessageEvent) => void)[]
  restore: () => void
} {
  const listeners: Record<string, ((event: MessageEvent) => void)[]> = {}
  const parentPostMessage = vi.fn()
  const win: MockWindow = {
    addEventListener: (type, listener) => {
      listeners[type] = listeners[type] || []
      listeners[type]!.push(listener)
    },
    removeEventListener: (type, listener) => {
      if (listeners[type]) {
        listeners[type] = listeners[type]!.filter((l) => l !== listener)
      }
    },
    postMessage: vi.fn(),
    parent: { postMessage: parentPostMessage },
  }

  const originalWindow = (globalThis as { window?: unknown }).window
  // @ts-expect-error mocking window
  globalThis.window = win

  return {
    win,
    parentPostMessage,
    handlers: () => listeners['message'] || [],
    restore: () => {
      globalThis.window = originalWindow as Window
    },
  }
}

function dispatch(
  handlers: ((event: MessageEvent) => void)[],
  msg: unknown,
  origin = LOCAL_ORIGIN
): void {
  for (const handler of handlers) {
    handler({ data: msg, origin } as MessageEvent)
  }
}

describe('@edgecms/client Draft Preview Bridge', () => {
  it('sends preview update to target window', () => {
    const postMessage = vi.fn()
    const mockWindow = { postMessage } as unknown as Window

    const payload = { title: 'Draft in progress', body: 'Draft body' }
    sendDraftPreviewUpdate(mockWindow, payload, {
      token: 'preview-token-123',
      targetOrigin: 'https://preview.my-app.com',
    })

    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith(
      {
        type: EDGECMS_PREVIEW_MESSAGE_TYPE,
        token: 'preview-token-123',
        payload,
      },
      'https://preview.my-app.com'
    )
  })

  it('sends preview ready notification', () => {
    const postMessage = vi.fn()
    const mockParent = { postMessage } as unknown as Window

    sendPreviewReadyNotification(mockParent, 'https://cms.my-app.com')
    expect(postMessage).toHaveBeenCalledTimes(1)
    expect(postMessage).toHaveBeenCalledWith(
      { type: EDGECMS_PREVIEW_READY_TYPE },
      'https://cms.my-app.com'
    )
  })

  // Restated to the deny-by-default contract (lane r3-client-preview, board row CP-7):
  // the original case subscribed with `{ token }` only, which asserted that an omitted
  // `allowedOrigin` still delivers drafts. An origin-mismatch rejection is ADDED, so the
  // case is strictly stronger than before; no prior assertion was relaxed.
  it('subscribes to window message events and verifies token', () => {
    const { handlers, restore } = installMockWindow()

    try {
      const received: unknown[] = []
      const unsubscribe = listenToDraftPreview(
        (data) => {
          received.push(data)
        },
        { token: 'secret-token', allowedOrigin: LOCAL_ORIGIN }
      )

      // Ignore unrelated message
      dispatch(handlers(), { type: 'OTHER_EVENT' })
      expect(received).toHaveLength(0)

      // Ignore message with wrong token
      dispatch(
        handlers(),
        {
          type: EDGECMS_PREVIEW_MESSAGE_TYPE,
          token: 'wrong-token',
          payload: { text: 'bad' },
        },
        LOCAL_ORIGIN
      )
      expect(received).toHaveLength(0)

      // Ignore right token arriving from an origin we did not allow
      dispatch(
        handlers(),
        {
          type: EDGECMS_PREVIEW_MESSAGE_TYPE,
          token: 'secret-token',
          payload: { text: 'cross-origin' },
        },
        'https://evil.example.com'
      )
      expect(received).toHaveLength(0)

      // Accept message with correct token from the allowed origin
      dispatch(
        handlers(),
        {
          type: EDGECMS_PREVIEW_MESSAGE_TYPE,
          token: 'secret-token',
          payload: { text: 'valid-draft' },
        },
        LOCAL_ORIGIN
      )
      expect(received).toHaveLength(1)
      expect(received[0]).toEqual({ text: 'valid-draft' })

      // Unsubscribe
      unsubscribe()
      dispatch(
        handlers(),
        {
          type: EDGECMS_PREVIEW_MESSAGE_TYPE,
          token: 'secret-token',
          payload: { text: 'after-unsubscribe' },
        },
        LOCAL_ORIGIN
      )
      expect(received).toHaveLength(1)
    } finally {
      restore()
    }
  })
})

describe('preview handshake is deny-by-default for origins', () => {
  // CP-1 / D1 — packages/client/src/preview.ts:42 `options?.targetOrigin || '*'`
  it('CP-1 sendDraftPreviewUpdate omitting targetOrigin fails closed (no postMessage, throws)', () => {
    const postMessage = vi.fn()
    const mockWindow = { postMessage } as unknown as Window

    expect(() => sendDraftPreviewUpdate(mockWindow, { title: 'unpublished draft' })).toThrow(
      /targetOrigin/
    )
    expect(postMessage).not.toHaveBeenCalled()
  })

  // CP-1b / D1 — an explicit wildcard must still require the named opt-in
  it('CP-1b sendDraftPreviewUpdate rejects an explicit wildcard targetOrigin without allowAnyOrigin', () => {
    const postMessage = vi.fn()
    const mockWindow = { postMessage } as unknown as Window

    expect(() =>
      sendDraftPreviewUpdate(
        mockWindow,
        { title: 'unpublished draft' },
        { targetOrigin: '*', token: 'signed-preview-token' }
      )
    ).toThrow(/allowAnyOrigin/)
    expect(postMessage).not.toHaveBeenCalled()
  })

  // CP-2 / D2 — preview.ts:50 `targetOrigin: string = '*'`
  it('CP-2 sendPreviewReadyNotification omitting targetOrigin fails closed (no postMessage, throws)', () => {
    const postMessage = vi.fn()
    const mockParent = { postMessage } as unknown as Window

    // @ts-expect-error asserting the runtime contract for an omitted origin
    expect(() => sendPreviewReadyNotification(mockParent)).toThrow(/targetOrigin/)
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('CP-2b sendPreviewReadyNotification rejects an explicit wildcard without allowAnyOrigin', () => {
    const postMessage = vi.fn()
    const mockParent = { postMessage } as unknown as Window

    expect(() => sendPreviewReadyNotification(mockParent, '*')).toThrow(/allowAnyOrigin/)
    expect(postMessage).not.toHaveBeenCalled()
  })

  // CP-3 / D3 — preview.ts:78 skips the origin check when allowedOrigin is omitted
  it('CP-3 listenToDraftPreview omitting allowedOrigin fails closed (throws, never delivers)', () => {
    const { handlers, parentPostMessage, restore } = installMockWindow()

    try {
      const received: unknown[] = []
      expect(() => listenToDraftPreview((data) => received.push(data), { token: 'secret-token' })).toThrow(
        /allowedOrigin/
      )
      expect(handlers()).toHaveLength(0)
      expect(parentPostMessage).not.toHaveBeenCalled()

      // A wildcard sender must still be refused: no listener exists to deliver to.
      dispatch(
        handlers(),
        { type: EDGECMS_PREVIEW_MESSAGE_TYPE, token: 'secret-token', payload: { text: 'stolen' } },
        'https://evil.example.com'
      )
      expect(received).toHaveLength(0)
    } finally {
      restore()
    }
  })

  it('CP-3b listenToDraftPreview rejects an explicit allowedOrigin "*" without allowAnyOrigin', () => {
    const { restore } = installMockWindow()

    try {
      expect(() => listenToDraftPreview(() => {}, { allowedOrigin: '*' })).toThrow(/allowAnyOrigin/)
    } finally {
      restore()
    }
  })

  // CP-4 / preview.ts:96 — the handshake used the '*' default to broadcast to the parent
  it('CP-4 listenToDraftPreview pins the READY handshake to allowedOrigin (never "*")', () => {
    const { parentPostMessage, restore } = installMockWindow()

    try {
      const unsubscribe = listenToDraftPreview(() => {}, {
        allowedOrigin: 'https://cms.my-app.com',
        token: 'secret-token',
      })

      expect(parentPostMessage).toHaveBeenCalledTimes(1)
      expect(parentPostMessage).toHaveBeenCalledWith(
        { type: EDGECMS_PREVIEW_READY_TYPE },
        'https://cms.my-app.com'
      )
      for (const call of parentPostMessage.mock.calls) {
        expect(call[1]).not.toBe('*')
      }
      unsubscribe()
    } finally {
      restore()
    }
  })

  // CP-5 — additive-safe wildcard escape hatch (contract: opt-in must actually work)
  it('CP-5 allowAnyOrigin opt-in is honoured for send, ready and listen', () => {
    const postMessage = vi.fn()
    sendDraftPreviewUpdate({ postMessage } as unknown as Window, { a: 1 }, {
      targetOrigin: '*',
      allowAnyOrigin: true,
    })
    expect(postMessage).toHaveBeenCalledWith(
      { type: EDGECMS_PREVIEW_MESSAGE_TYPE, token: undefined, payload: { a: 1 } },
      '*'
    )

    const readyPostMessage = vi.fn()
    sendPreviewReadyNotification({ postMessage: readyPostMessage } as unknown as Window, '*', {
      allowAnyOrigin: true,
    })
    expect(readyPostMessage).toHaveBeenCalledWith({ type: EDGECMS_PREVIEW_READY_TYPE }, '*')

    const { handlers, parentPostMessage, restore } = installMockWindow()
    try {
      const received: unknown[] = []
      const unsubscribe = listenToDraftPreview((data) => received.push(data), {
        allowAnyOrigin: true,
      })
      dispatch(
        handlers(),
        { type: EDGECMS_PREVIEW_MESSAGE_TYPE, payload: { text: 'opted-in' } },
        'https://anyone.example.com'
      )
      expect(received).toEqual([{ text: 'opted-in' }])
      expect(parentPostMessage).toHaveBeenCalledWith({ type: EDGECMS_PREVIEW_READY_TYPE }, '*')
      unsubscribe()
    } finally {
      restore()
    }
  })

  // CP-6 — the pre-existing invalid-window / SSR guards must stay silent no-ops
  it('CP-6 keeps the missing-window and top-level-page no-ops instead of throwing', () => {
    expect(() => sendDraftPreviewUpdate(undefined, { foo: 'bar' })).not.toThrow()
    expect(() => sendDraftPreviewUpdate(null as unknown as Window, { foo: 'bar' })).not.toThrow()

    const { win, parentPostMessage, restore } = installMockWindow()
    try {
      // Top-level page: parent === window, so there is nobody to notify.
      const selfWindow = win as unknown as Window
      ;(win as { parent: unknown }).parent = selfWindow
      // @ts-expect-error asserting the runtime contract for an omitted origin
      expect(() => sendPreviewReadyNotification(selfWindow)).not.toThrow()
      expect(parentPostMessage).not.toHaveBeenCalled()
    } finally {
      restore()
    }

    const originalWindow = (globalThis as { window?: unknown }).window
    // @ts-expect-error simulating SSR
    delete globalThis.window
    try {
      let cleanup: unknown
      expect(() => {
        cleanup = listenToDraftPreview(() => {})
      }).not.toThrow()
      expect(typeof (cleanup as () => void)).toBe('function')
      expect(() => (cleanup as () => void)()).not.toThrow()
      // The `window.parent` default must resolve lazily: a zero-arg call used to
      // evaluate `window.parent` eagerly and throw ReferenceError under SSR.
      expect(() => sendPreviewReadyNotification()).not.toThrow()
      expect(() => sendPreviewReadyNotification(undefined, 'https://cms.my-app.com')).not.toThrow()
      expect(() =>
        sendPreviewReadyNotification(null as unknown as Window, 'https://cms.my-app.com')
      ).not.toThrow()
    } finally {
      globalThis.window = originalWindow as Window
    }
  })
})
