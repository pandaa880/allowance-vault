/** An error reduced to what may be logged: a code or a class name, never its message. */
const SAFE_LABEL = /^[A-Za-z0-9_]{1,40}$/;

export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  if (!SAFE_LABEL.test(error.name)) return 'unknown error';
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && SAFE_LABEL.test(code) ? `${error.name} ${code}` : error.name;
}
