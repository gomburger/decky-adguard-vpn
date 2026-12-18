// The icon put into Steam's header (addHeaderIcon in src/steam-internals.ts).

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import "./support/src-hooks.mjs";

globalThis.window = globalThis;
globalThis.document = { getElementById: () => "root" };
const element = (type, props, ...children) => ({ $$typeof: "element", type, key: props?.key ?? null,
    props: { ...props, ...(children.length ? { children: children.length > 1 ? children : children[0] } : {}) } });
globalThis.SP_REACT = { createElement: element };

// As Steam's: the header's children are the icons, the battery among them, which the
// controller settings leave out.
const Clock = () => "clock";
const Battery = (props) => ({ neverShowBatteryPercent: props.no });
const Header = (props) => props.visible === false ? null : element("Provider", { region: props.quickAccessHeader ? 1 : 0 },
    element("Bar", null, false, element("Fragment", null, !props.bare && element(Battery, { onClick: 1 }), element("Boundary", null, element(Clock)))));
let memo, fibers, works;
globalThis.DFL = {
    findVar: (filter) => [null, 1, { $$typeof: "memo", type: Clock }, memo].find(filter),
    getReactRoot: () => fibers,
};

const { addHeaderIcon } = await import("../../src/steam-internals.ts");
const icon = element("Icon", { key: "icon" });
const add = (what = icon) => addHeaderIcon(what, (can) => works.push(can));
const soon = () => new Promise((done) => setTimeout(done, 2));

beforeEach(() => {
    works = [];
    memo = { $$typeof: "memo", type: Header };
    const up = { elementType: memo, type: Header, alternate: { elementType: memo, type: Header } };
    fibers = { type: "App", child: { type: "Page", sibling: up } };
});

test("the icon is drawn left of the battery, the rest as before", async () => {
    add();
    const [, icons] = memo.type({}).props.children.props.children;
    const [first, second] = icons.props.children;
    assert.deepEqual(first.props.children, [icon, element(Battery, { onClick: 1 })]);
    assert.deepEqual(second, element("Boundary", null, element(Clock)));
    assert.equal(memo.type({ visible: false }), null);
    await soon();
    assert.deepEqual(works, [true]);
});

test("headers already up take it too, and all is put back", () => {
    const remove = add();
    const { sibling } = fibers.child;
    for (const type of [memo.type, sibling.type, sibling.alternate.type]) assert.notEqual(type, Header);
    remove();
    for (const type of [memo.type, sibling.type, sibling.alternate.type]) assert.equal(type, Header);
});

test("with another plugin's icon too, both are drawn, and ours goes when removed", () => {
    const remove = add();
    add(element("Other", null));
    const drawn = () => JSON.stringify(memo.type({}));
    assert.ok(drawn().includes('"Icon"') && drawn().includes('"Other"'));
    remove();
    assert.notEqual(memo.type, Header);  // the other's stays
    assert.ok(!drawn().includes('"Icon"') && drawn().includes('"Other"'));
});

test("a header drawn without a battery counts only until one is drawn with it", async () => {
    add();
    assert.deepEqual(memo.type({ bare: true }), Header({ bare: true }));
    await soon();
    assert.deepEqual(works, [true, false]);
    memo.type({});
    memo.type({ bare: true });
    await soon();
    assert.deepEqual(works, [true, false, true]);
});

test("removed, it tells nothing more", async () => {
    const remove = add();
    memo.type({ bare: true });
    remove();
    await soon();
    assert.deepEqual(works, [true]);
});

test("no fibers to read, only headers made from here on change", () => {
    fibers = undefined;
    const remove = add();
    assert.notEqual(memo.type, Header);
    remove();
    assert.equal(memo.type, Header);
});

test("no header, or no findVar (Decky Loader 3): nothing happens, and it does not work", () => {
    memo = undefined;
    add()();
    const { findVar } = DFL;
    delete DFL.findVar;
    add()();
    DFL.findVar = findVar;
    assert.deepEqual(works, []);
});
