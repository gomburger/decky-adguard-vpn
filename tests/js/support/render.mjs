// A stand-in for React that draws a component into a plain tree, enough to see what
// the panel shows for a state: the text, the buttons and what they do. Each mounted
// root keeps its hooks' state between draws like React does (by call order); a set
// state takes effect at the next draw(). Effects never run: they measure Steam's DOM.

let hooks = null;   // the hook slots of the component being drawn
let slot = 0;

globalThis.SP_REACT = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    createRef: () => ({ current: null }),
    useState(initial) {
        const store = hooks;
        const at = slot++;
        if (!(at in store)) store[at] = typeof initial === "function" ? initial() : initial;
        const set = (value) => {
            store[at] = typeof value === "function" ? value(store[at]) : value;
        };
        return [store[at], set];
    },
    useRef(initial) {
        const at = slot++;
        if (!(at in hooks)) hooks[at] = { current: initial };
        return hooks[at];
    },
    useCallback: (fn) => (slot++, fn),
    useEffect: () => { slot++; },
    useLayoutEffect: () => { slot++; },
};

// Calls function components down to plain elements. A nested component gets hook
// slots of its own, fresh at each draw.
function expand(node) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node !== "object") return node;
    if (typeof node.type === "function") {
        const [outer, outerSlot] = [hooks, slot];
        hooks = [];
        slot = 0;
        try {
            return expand(node.type(node.props));
        }
        finally {
            [hooks, slot] = [outer, outerSlot];
        }
    }
    return { type: node.type, props: { ...node.props, children: expand(node.props.children) } };
}

export function mount(component, props = {}) {
    const store = [];
    return {
        draw() {
            hooks = store;
            slot = 0;
            const out = component(props);
            hooks = null;
            return expand(out);
        },
    };
}

// Every element in the tree, depth first.
export function elements(tree) {
    const found = [];
    const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        found.push(node);
        walk(node.props.children);
    };
    walk(tree);
    return found;
}

// The text an element shows, its children's included.
export function textOf(node) {
    if (node === null || node === undefined) return "";
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (typeof node !== "object") return String(node);
    return textOf(node.props.children);
}

// Every piece of text the tree shows: child strings and the labels Steam's
// components draw from their props.
export function texts(tree) {
    const found = [];
    const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node === null || node === undefined || typeof node === "boolean") return;
        if (typeof node !== "object") {
            if (String(node).trim()) found.push(String(node));
            return;
        }
        for (const key of ["label", "description", "title", "onSecondaryActionDescription", "onOKActionDescription", "onCancelActionDescription"]) {
            if (typeof node.props[key] === "string") found.push(node.props[key]);
        }
        if (node.type !== "style") walk(node.props.children);
    };
    walk(tree);
    return found;
}

// Buttons by what they say: ButtonItem, DialogButton and ToggleField.
export function buttons(tree) {
    return elements(tree)
        .filter((node) => ["ButtonItem", "DialogButton", "ToggleField"].includes(node.type))
        .map((node) => ({ text: node.type === "ToggleField" ? node.props.label : textOf(node), node }));
}

// The ids of the buttons that open a modal (focus.ts Opener), in order.
export function openers(tree) {
    return elements(tree).map((node) => node.props["data-adguard-vpn-opener"]).filter(Boolean);
}

// The sections' keys, in order.
export function sections(tree) {
    return elements(tree).filter((node) => node.type === "PanelSection").map((node) => node.props.key ?? null);
}
