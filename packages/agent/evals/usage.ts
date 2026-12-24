/** The tokens the replies say they used. For the printed summary only: the limit never reads it. */
import type { TokenUsage } from '../src/infrastructure/model/deepseek-reply.js';
import type { DeepSeekModel } from '../src/infrastructure/model/deepseek-request.js';
import { costPico, formatUsd } from './spend.js';

export function createUsageMeter(model: DeepSeekModel) {
  let prompt = 0n;
  let completion = 0n;
  let without = 0;
  return {
    add(usage: TokenUsage | null): void {
      if (usage === null) {
        without += 1;
        return;
      }
      prompt += BigInt(usage.promptTokens);
      completion += BigInt(usage.completionTokens);
    },
    summary: (): string =>
      `used by the replies: ${prompt} prompt and ${completion} completion tokens ` +
      `(${without} replies gave no usage), USD ${formatUsd(costPico(model, prompt, completion))} ` +
      'at peak cache-miss prices',
  };
}
