import type { SupportedErrorEvent } from '../container/runtime-error/render-error'
import { getOriginalStackFrames } from '../../shared/stack-frame'
import type { OriginalStackFrame } from '../../shared/stack-frame'
import { getErrorSource } from '../../../shared/lib/error-source'
import { parseStack } from '../../../server/lib/parse-stack'
import React from 'react'

export type ReadyErrorCause = {
  error: Error
  frames: () => Promise<readonly OriginalStackFrame[]>
  cause?: ReadyErrorCause
  aggregateErrors?: ReadyErrorCause[]
}

export type ReadyRuntimeError = {
  id: number
  runtime: true
  error: Error & { environmentName?: string }
  frames: () => Promise<readonly OriginalStackFrame[]>
  type: 'runtime' | 'console' | 'recoverable'
  cause?: ReadyErrorCause
  aggregateErrors?: ReadyErrorCause[]
}

export const useFrames = (
  error: ReadyRuntimeError | null
): readonly OriginalStackFrame[] => {
  if (!error) return []

  const frames = error.frames
  return React.use(frames())
}

export function getErrorByType(
  event: SupportedErrorEvent,
  isAppDir: boolean
): ReadyRuntimeError {
  const readyRuntimeError: ReadyRuntimeError = {
    id: event.id,
    runtime: true,
    error: event.error,
    type: event.type,
    // createMemoizedPromise dedups calls to getOriginalStackFrames
    frames: createMemoizedPromise(async () => {
      return await getOriginalStackFrames(
        event.frames,
        getErrorSource(event.error),
        isAppDir
      )
    }),
    cause: getCauseChain(event.error, isAppDir),
    aggregateErrors: getAggregateErrors(event.error, isAppDir),
  }
  return readyRuntimeError
}

function getCauseChain(
  error: Error,
  isAppDir: boolean,
  depth: number = 0
): ReadyErrorCause | undefined {
  if (depth >= 5) return undefined
  const cause = error.cause
  if (!(cause instanceof Error)) return undefined

  const frames = parseStack(cause.stack || '')
  return {
    error: cause,
    frames: createMemoizedPromise(async () => {
      return await getOriginalStackFrames(
        frames,
        getErrorSource(cause),
        isAppDir
      )
    }),
    cause: getCauseChain(cause, isAppDir, depth + 1),
    aggregateErrors: getAggregateErrors(cause, isAppDir, depth + 1),
  }
}

function getAggregateErrors(
  error: Error,
  isAppDir: boolean,
  depth: number = 0
): ReadyErrorCause[] | undefined {
  if (depth >= 5) return undefined
  if (
    !(error instanceof AggregateError) ||
    !Array.isArray(error.errors) ||
    error.errors.length === 0
  ) {
    return undefined
  }

  const maxErrors = 5
  return error.errors
    .filter((e: unknown): e is Error => e instanceof Error)
    .slice(0, maxErrors)
    .map((childError) => {
      const frames = parseStack(childError.stack || '')
      return {
        error: childError,
        frames: createMemoizedPromise(async () => {
          return await getOriginalStackFrames(
            frames,
            getErrorSource(childError),
            isAppDir
          )
        }),
        cause: getCauseChain(childError, isAppDir, depth + 1),
        aggregateErrors: getAggregateErrors(childError, isAppDir, depth + 1),
      }
    })
}

function createMemoizedPromise<T>(
  promiseFactory: () => Promise<T>
): () => Promise<T> {
  const cachedPromise = promiseFactory()
  return function (): Promise<T> {
    return cachedPromise
  }
}
