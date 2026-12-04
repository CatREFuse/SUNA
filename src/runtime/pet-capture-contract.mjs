// Shared by the renderer and trusted native host; no filesystem or screen APIs.
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
export const MAX_CAPTURE_SIDE = 1024;
export function petIdentity(pet) {
  return JSON.stringify([pet?.type, pet?.url, pet?.columns ?? 1, pet?.rows ?? 1, pet?.fps ?? 8]);
}
