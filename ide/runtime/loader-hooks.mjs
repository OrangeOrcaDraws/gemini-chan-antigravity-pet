const sidecarSdkUrl = new URL('./sidecar-sdk.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: sidecarSdkUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
