// @decky/api as src/ uses it: calls to the backend answer as a test sets them in
// answers (by default never, as there is no backend), and every call is kept in asked.

export const answers = {};
export const asked = [];

export const callable = (name) => (...args) => {
    asked.push([name, ...args]);
    return answers[name] ? answers[name](...args) : new Promise(() => {});
};

export const definePlugin = (fn) => fn;

// Events as Decky's API 2 has them: listeners by event name, and emit() to send
// one as main.py would. Toasts raised are kept in toasts.
export const listeners = new Map();
export const addEventListener = (event, listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(listener);
    return listener;
};
export const removeEventListener = (event, listener) => listeners.get(event)?.delete(listener);
export const emit = (event, ...args) => listeners.get(event)?.forEach((listener) => listener(...args));
export const toasts = [];
export const toaster = { toast: (data) => toasts.push(data) };
