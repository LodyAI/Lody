/** What each owner answered last per scope, kept for as long as the owner lives. */
export function scopedCache<Owner extends object, Value>() {
  const owners = new WeakMap<Owner, Map<string, Value>>();
  return {
    /** The scope comes back with the value, because `null` may be a valid answer. */
    read(owner: Owner | null | undefined, scope: string) {
      const answers = owner ? owners.get(owner) : undefined;
      // The cast is safe: `has` just found this scope.
      return answers?.has(scope) ? { scope, value: answers.get(scope) as Value } : undefined;
    },
    write(owner: Owner, scope: string, value: Value) {
      const answers = owners.get(owner) ?? new Map<string, Value>();
      owners.set(owner, answers.set(scope, value));
    },
  };
}
