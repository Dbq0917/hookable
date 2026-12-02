import type { NestedHooks, HookCallback, CallHookOptions } from "./types.ts";

export class HookTimeoutError extends Error {
  /** Name of the hook whose chain was stopped */
  hookName: string;
  /** Number of hooks that had already been started when the chain stopped */
  started: number;
  /** Why the chain was stopped */
  reason: "timeout" | "aborted";

  constructor(hookName: string, started: number, reason: "timeout" | "aborted") {
    super(
      `Hook "${hookName}" ${reason === "timeout" ? "timed out" : "aborted"} ` +
        `(${started} hook(s) started)`,
    );
    this.name = "HookTimeoutError";
    this.hookName = hookName;
    this.started = started;
    this.reason = reason;
  }
}

export function flatHooks<T>(
  configHooks: NestedHooks<T>,
  hooks: T = {} as T,
  parentName?: string,
): T {
  for (const key in configHooks) {
    // @ts-ignore
    const subHook: T = configHooks[key];
    const name = parentName ? `${parentName}:${key}` : key;
    if (typeof subHook === "object" && subHook !== null) {
      flatHooks(subHook, hooks, name);
    } else if (typeof subHook === "function") {
      // @ts-ignore
      hooks[name] = subHook;
    }
  }
  return hooks as any;
}

export function mergeHooks<T>(...hooks: NestedHooks<T>[]): T {
  const finalHooks = {} as any;

  for (const hook of hooks) {
    const flatenHook = flatHooks(hook);
    for (const key in flatenHook) {
      if (finalHooks[key]) {
        finalHooks[key].push(flatenHook[key]);
      } else {
        finalHooks[key] = [flatenHook[key]];
      }
    }
  }

  for (const key in finalHooks) {
    if (finalHooks[key].length > 1) {
      const array = finalHooks[key];
      finalHooks[key] = (...arguments_: any[]) =>
        serial(array, (function_: any) => function_(...arguments_));
    } else {
      finalHooks[key] = finalHooks[key][0];
    }
  }

  return finalHooks as any;
}

export function serial<T>(tasks: T[], function_: (task: T) => Promise<any> | any): Promise<any> {
  // eslint-disable-next-line unicorn/no-array-reduce
  return tasks.reduce((promise, task) => promise.then(() => function_(task)), Promise.resolve());
}

// https://developer.chrome.com/blog/devtools-modern-web-debugging/#linked-stack-traces

type CreateTask = (name?: string) => {
  run: (function_: () => Promise<any> | any) => Promise<any> | any;
};

declare global {
  interface Console {
    createTask?: CreateTask;
  }
}

const createTask = /* @__PURE__ */ (() => {
  if (console.createTask) {
    return console.createTask;
  }
  const defaultTask: ReturnType<CreateTask> = { run: (fn) => fn() };
  return () => defaultTask;
})();

export function callHooks(
  hooks: HookCallback[],
  args: any[],
  startIndex: number,
  task?: ReturnType<CreateTask>,
): Promise<any> | void {
  for (let i = startIndex; i < hooks.length; i += 1) {
    try {
      const result = task ? task.run(() => hooks[i](...args)) : hooks[i](...args);
      // Use thenable check to support cross-realm Promises (e.g. from vm/jiti).
      if (result && typeof (result as any).then === "function") {
        return Promise.resolve(result).then(() => callHooks(hooks, args, i + 1, task));
      }
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

export function serialTaskCaller(
  hooks: HookCallback[],
  args: any[],
  name: string,
  options?: CallHookOptions,
): Promise<any> | void {
  if (hooks.length > 0) {
    const task = createTask(name);
    if (options && (options.timeout !== undefined || options.signal)) {
      return callHooksWithTimeout(hooks, args, 0, task, name, options);
    }
    return callHooks(hooks, args, 0, task);
  }
}

export function parallelTaskCaller(
  hooks: HookCallback[],
  args: any[],
  name: string,
): Promise<any> | void {
  if (hooks.length > 0) {
    const task = createTask(name);
    return Promise.all(hooks.map((hook) => task.run(() => hook(...args))));
  }
}

/** @deprecated */
export function serialCaller(hooks: HookCallback[], arguments_?: any[]): Promise<any> {
  // eslint-disable-next-line unicorn/no-array-reduce
  return hooks.reduce(
    (promise, hookFunction) => promise.then(() => hookFunction(...(arguments_ || []))),
    Promise.resolve(),
  );
}

/** @deprecated */
export function parallelCaller(hooks: HookCallback[], args?: any[]): Promise<any> {
  return Promise.all(hooks.map((hook) => hook(...(args || []))));
}

export function callEachWith(callbacks: Array<(arg0: any) => any>, arg0?: any): void {
  // eslint-disable-next-line unicorn/no-useless-spread
  for (const callback of [...callbacks]) {
    callback(arg0);
  }
}

// Internal helpers

const STOPPED = /* @__PURE__ */ Symbol("hookable:stopped");

function callHooksWithTimeout(
  hooks: HookCallback[],
  args: any[],
  startIndex: number,
  task: ReturnType<CreateTask> | undefined,
  name: string,
  options: CallHookOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let started = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const stop = (reason: "timeout" | "aborted") => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new HookTimeoutError(name, started, reason));
    };

    const onAbort = () => stop("aborted");

    if (options.timeout !== undefined) {
      timer = setTimeout(() => stop("timeout"), options.timeout);
      // Never keep the process alive just for this timer
      (timer as any).unref?.();
    }
    if (options.signal) {
      if (options.signal.aborted) {
        stop("aborted");
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    // Count started hooks and refuse to start new ones once settled.
    // Running hooks are never interrupted: the chain below simply stops
    // iterating, so their side effects still land.
    const guardedTask: ReturnType<CreateTask> = {
      run: (fn) => {
        if (settled) {
          // eslint-disable-next-line no-throw-literal
          throw STOPPED;
        }
        started += 1;
        return task ? task.run(fn) : fn();
      },
    };

    Promise.resolve(callHooks(hooks, args, startIndex, guardedTask)).then(
      () => {
        settled = true;
        cleanup();
        resolve();
      },
      (error) => {
        if (error !== STOPPED) {
          settled = true;
          cleanup();
          reject(error);
        }
      },
    );
  });
}
