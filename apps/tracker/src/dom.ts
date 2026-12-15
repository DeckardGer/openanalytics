/**
 * Shared DOM listener helper.
 *
 * Centralising `addEventListener`/`removeEventListener` and the common
 * capture-passive options keeps those long property names once in the bundle
 * rather than at every signal module.
 */

export type ListenerTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

export const CAPTURE_PASSIVE: AddEventListenerOptions = { capture: true, passive: true }

export function on(
  target: ListenerTarget | null | undefined,
  types: string,
  handler: EventListener,
  options?: AddEventListenerOptions,
): () => void {
  const list = types.split(' ')
  for (const type of list) target?.addEventListener(type, handler, options)
  return () => {
    for (const type of list) target?.removeEventListener(type, handler, options)
  }
}
