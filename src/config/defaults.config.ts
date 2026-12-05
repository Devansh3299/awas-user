/**
 * Execution defaults for new users and for requests without a stored LLM connection.
 * Overridable by environment so a deployment can default to local execution.
 */
export const DEFAULT_EXECUTION_MODE =
  process.env.AWAS_DEFAULT_EXECUTION_MODE || 'cloud';

export const DEFAULT_MODEL_ID =
  process.env.AWAS_DEFAULT_MODEL_ID || 'google/gemini-2.5-flash';

/** Values for the `create` branch of userSettings upserts (mirrors the schema defaults when unset). */
export function executionDefaults() {
  return {
    defaultExecutionMode: DEFAULT_EXECUTION_MODE,
    defaultModelId: DEFAULT_MODEL_ID,
  };
}

/** Local provider used when the user has no enabled local LLM connection. */
export function localFallback() {
  const isOllama = process.env.AWAS_DEFAULT_LOCAL_PROVIDER === 'ollama';
  return {
    providerId: isOllama ? 'ollama' : 'lm-studio',
    modelId:
      process.env.AWAS_DEFAULT_LOCAL_MODEL_ID ||
      (isOllama ? 'llama3.2' : 'google/gemma-4-12b-qat'),
    baseUrl: isOllama
      ? process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434/v1'
      : process.env.LM_STUDIO_BASE_URL || 'http://127.0.0.1:1234/v1',
    executionMode: 'local',
  };
}
