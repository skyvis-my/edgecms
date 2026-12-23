export type ServiceResult<
  T,
  E extends { code: string; message: string } = { code: string; message: string },
> =
  | { success: true; data: T }
  | { success: false; error: E }

export type ServiceResponseOptions = {
  successStatus?: number
  errorStatusMap?: Record<string, number>
  defaultErrorStatus?: number
}

const DEFAULT_ERROR_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  NOT_FOUND: 404,
  CONFLICT: 409,
  MANAGED_SCHEMA_IMMUTABLE: 409,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  QUOTA_EXCEEDED: 402,
  RATE_LIMITED: 429,
  // PE-279: MAIN parity — webhook cap identical request was 429 MAIN / 400 PUB.
  LIMIT_EXCEEDED: 429,
  CONFIG_ERROR: 500,
}

function resolveErrorStatus(
  code: string,
  options?: ServiceResponseOptions
): number {
  return (
    options?.errorStatusMap?.[code] ??
    DEFAULT_ERROR_STATUS_BY_CODE[code] ??
    options?.defaultErrorStatus ??
    400
  )
}

export function toServiceResponse<
  T,
  E extends { code: string; message: string },
>(
  set: { status?: number | string | unknown },
  result: ServiceResult<T, E>,
  options?: ServiceResponseOptions
): ServiceResult<T, E> {
  if (!result.success) {
    set.status = resolveErrorStatus(result.error.code, options)
    return result
  }

  if (options?.successStatus) {
    set.status = options.successStatus
  }
  return result
}

export function createErrorEnvelope<C extends string = string>(
  code: C,
  message: string,
  details?: unknown
) {
  return {
    success: false as const,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  }
}
