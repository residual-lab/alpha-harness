import { errorMessage } from '@/api/http'

export function copyFromWorker<F extends (...args: never[]) => string | Promise<string>>(
  worker: Worker,
  ...args: Parameters<F>
): Promise<void> {
  const text = new Promise<Blob>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<Blob | string>) =>
      typeof data === 'string' ? reject(new Error(data)) : resolve(data)
    worker.onerror = (event) => reject(new Error(event.message || 'Could not start the copy.'))
    worker.postMessage(args)
  }).finally(() => worker.terminate())
  const write = new Promise<void>((resolve, reject) => {
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': text })]).then(resolve, reject)
  })
  return Promise.all([text, write]).then(() => undefined)
}

export function copyText<T>(work: () => Promise<T>, toText: (value: T) => string): Promise<T> {
  const result = new Promise<T>((resolve) => resolve(work()))
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    return result.then(async (value) => {
      await navigator.clipboard.writeText(toText(value))
      return value
    })
  }
  const blob = result.then((value) => new Blob([toText(value)], { type: 'text/plain' }))
  const write = new Promise<void>((resolve, reject) => {
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(resolve, reject)
  })
  return Promise.all([blob, write]).then(() => result)
}

export function serveText<A extends unknown[]>(make: (...args: A) => string | Promise<string>) {
  const scope = self as unknown as Worker
  scope.onmessage = async ({ data }: MessageEvent<A>) => {
    try {
      scope.postMessage(new Blob([await make(...data)], { type: 'text/plain' }))
    } catch (error) {
      scope.postMessage(errorMessage(error))
    }
  }
}
