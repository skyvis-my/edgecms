import { apiClient } from './api-client'

type EdenResponse<T> = {
  data: T | null
  error: unknown
}

export function normalizeEdenResponse<T>(response: EdenResponse<T>) {
  if (response.error) {
    throw response.error
  }
  if (response.data === null) {
    throw new Error('Eden response is missing data')
  }
  return response.data
}

export async function edenGet<T>(path: string) {
  const response = await apiClient.get<T>(path)
  return response.data
}

export async function edenPost<T>(path: string, body: unknown) {
  const response = await apiClient.post<T>(path, body)
  return response.data
}

export async function edenPut<T>(path: string, body: unknown) {
  const response = await apiClient.put<T>(path, body)
  return response.data
}

export async function edenDelete(path: string) {
  await apiClient.delete(path)
}
