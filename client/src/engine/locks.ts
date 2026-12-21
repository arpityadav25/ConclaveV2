const activeOperationKeys = new Set<string>();

/**
 * Prevents concurrent executions of the same per-project operation inside the
 * current tab, and uses the Web Locks API (when available) to prevent overlap
 * across tabs as well.
 */
export async function withProjectOperationLock<T>(
  key: string,
  operationLabel: string,
  fn: () => Promise<T>
): Promise<T> {
  if (activeOperationKeys.has(key)) {
    throw new Error(`${operationLabel} is already running for this project.`);
  }

  activeOperationKeys.add(key);
  try {
    const navLocks =
      typeof navigator !== 'undefined' && navigator.locks
        ? navigator.locks
        : null;

    if (navLocks && typeof navLocks.request === 'function') {
      return await navLocks.request(
        `conclave-op:${key}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) {
            throw new Error(
              `${operationLabel} is already running in another tab for this project.`
            );
          }
          return await fn();
        }
      );
    }

    return await fn();
  } finally {
    activeOperationKeys.delete(key);
  }
}

export function isProjectOperationLocked(key: string): boolean {
  return activeOperationKeys.has(key);
}
