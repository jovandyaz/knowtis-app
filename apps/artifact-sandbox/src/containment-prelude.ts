/** The WebRTC constructors the prelude removes from the window of a scripted render. */
export const WEBRTC_GLOBALS: readonly string[] = [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'RTCSessionDescription',
  'RTCIceCandidate',
  'RTCRtpSender',
  'RTCRtpReceiver',
];
/** The link types that name a resource hint. The child page's loader strips the same set. */
export const RESOURCE_HINT_RELS: readonly string[] = [
  'dns-prefetch',
  'preconnect',
  'prefetch',
  'prerender',
  'preload',
  'modulepreload',
];

interface PreludeConstants {
  webrtcGlobals: readonly string[];
  frameTags: readonly string[];
  hintLinks: string;
  declarativeShadowRoots: string;
  outsidePositions: readonly string[];
  htmlNamespace: string;
}

type Method = (...args: never[]) => unknown;
type Wrapper = (original: Method) => Method;
interface Scope {
  node: unknown;
  next: Scope | null;
}

const PRELUDE_CONSTANTS: PreludeConstants = {
  webrtcGlobals: WEBRTC_GLOBALS,
  frameTags: ['iframe', 'frame', 'object', 'embed'],
  hintLinks: RESOURCE_HINT_RELS.map((rel) => `link[rel~="${rel}" i]`).join(
    ', '
  ),
  declarativeShadowRoots: 'template[shadowrootmode], template[shadowroot]',
  outsidePositions: ['beforebegin', 'afterend'],
  htmlNamespace: 'http://www.w3.org/1999/xhtml',
};

// Serialized into the render, so it may use only its parameters and the realm's globals.
// A frame's realm and a hint's connection both exist on insertion, before any MutationObserver
// runs, so creation and markup paths refuse them up front. After setup the artifact owns every
// prototype and iterator, so this code never assigns into arrays or objects (inherited setters
// would run) nor iterates, spreads or destructures; built-ins get array literals and
// null-prototype dictionaries, since WebIDL reads a dictionary's missing members via [[Get]].
function containmentPrelude({
  webrtcGlobals,
  frameTags,
  hintLinks,
  declarativeShadowRoots,
  outsidePositions,
  htmlNamespace,
}: PreludeConstants): void {
  const call: (
    method: Method,
    self: unknown,
    args: ArrayLike<unknown>
  ) => unknown = Reflect.apply;
  const describe = Object.getOwnPropertyDescriptor;
  const define = Object.defineProperty;
  const prototypeOf = Object.getPrototypeOf;
  const toText = String;
  const create = Object.create;
  const assign = Object.assign;
  const dictionary = <T extends object>(members: T): T =>
    assign(create(null), members);
  const SecurityError = DOMException;
  const ELEMENT_NODE = Node.ELEMENT_NODE;
  const ATTRIBUTE_NODE = Node.ATTRIBUTE_NODE;
  const DOCUMENT_NODE = Node.DOCUMENT_NODE;
  const DOCUMENT_FRAGMENT_NODE = Node.DOCUMENT_FRAGMENT_NODE;
  const SET_ATTRIBUTE_NS_ARITY = 3;
  const refuse = (): never => {
    throw new SecurityError(
      'Knowtis artifacts cannot open connections or frames.',
      'SecurityError'
    );
  };
  for (const name of webrtcGlobals) {
    Reflect.deleteProperty(window, name);
    if (name in window) {
      define(window, name, { get: refuse, configurable: false });
    }
  }

  const lookup = (keys: readonly string[]): Record<string, boolean> => {
    const table: Record<string, boolean> = Object.create(null);
    for (const key of keys) {
      table[key] = true;
    }
    return table;
  };
  const live = document;
  const FRAME_TAG = lookup(frameTags);
  const OUTSIDE = lookup(outsidePositions);
  const FRAMES = frameTags.join(', ');
  const STRIPPED = `${FRAMES}, ${hintLinks}`;
  const PROBED = `${STRIPPED}, noscript, ${declarativeShadowRoots}`;
  const accessor = (proto: object, name: string): PropertyDescriptor => {
    const found = describe(proto, name);
    if (found === undefined) {
      throw new TypeError(`${name} is missing`);
    }
    return found;
  };
  const getter = (proto: object, name: string): Method =>
    accessor(proto, name).get as Method;
  const lower = String.prototype.toLowerCase as Method;
  const lastIndexOf = String.prototype.lastIndexOf as Method;
  const sliceText = String.prototype.slice as Method;
  const nodeType = getter(Node.prototype, 'nodeType');
  const ownerDocument = getter(Node.prototype, 'ownerDocument');
  const parentNode = getter(Node.prototype, 'parentNode');
  const parentElement = getter(Node.prototype, 'parentElement');
  const contentType = getter(Document.prototype, 'contentType');
  const localName = getter(Element.prototype, 'localName');
  const namespaceURI = getter(Element.prototype, 'namespaceURI');
  const templateContent = getter(HTMLTemplateElement.prototype, 'content');
  const shadowHost = getter(ShadowRoot.prototype, 'host');
  const openShadowRoot = getter(Element.prototype, 'shadowRoot');
  const attributeName = getter(Attr.prototype, 'localName');
  const attributeValue = getter(Attr.prototype, 'value');
  const attributeOwner = getter(Attr.prototype, 'ownerElement');
  const attachedRoots = new WeakMap<object, unknown>();
  const linkTokenLists = new WeakMap<object, unknown>();
  const attributeMaps = new WeakMap<object, unknown>();
  const weakGet = WeakMap.prototype.get as Method;
  const weakSet = WeakMap.prototype.set as Method;
  const observe = MutationObserver.prototype.observe as Method;
  const listLength = getter(NodeList.prototype, 'length');
  const listItem = NodeList.prototype.item as Method;
  const addedNodes = getter(MutationRecord.prototype, 'addedNodes');
  const removeElement = Element.prototype.remove as Method;
  const matches = Element.prototype.matches as Method;
  const importNode = Document.prototype.importNode as Method;
  const createElement = Document.prototype.createElement as Method;
  const setAttribute = Element.prototype.setAttribute as Method;
  const setInnerHTML = accessor(Element.prototype, 'innerHTML').set as Method;
  const QUERY: Record<number, Method> = Object.assign(Object.create(null), {
    [ELEMENT_NODE]: Element.prototype.querySelectorAll,
    [DOCUMENT_NODE]: Document.prototype.querySelectorAll,
    [DOCUMENT_FRAGMENT_NODE]: DocumentFragment.prototype.querySelectorAll,
  });
  const EMPTY: Record<number, Method> = Object.assign(Object.create(null), {
    [ELEMENT_NODE]: Element.prototype.replaceChildren,
    [DOCUMENT_NODE]: Document.prototype.replaceChildren,
    [DOCUMENT_FRAGMENT_NODE]: DocumentFragment.prototype.replaceChildren,
  });
  const inert = call(
    DOMImplementation.prototype.createHTMLDocument as Method,
    live.implementation,
    ['']
  );
  const inertXml = call(
    DOMImplementation.prototype.createDocument as Method,
    live.implementation,
    [null, null, null]
  );
  const inertBody = call(createElement, inert, ['body']);
  const inertLink = call(createElement, inert, ['link']);

  const text = (method: Method, self: unknown, args: unknown[] = []): string =>
    call(method, self, args) as string;
  const typeOf = (node: unknown): number => call(nodeType, node, []) as number;
  const nodeOrNull = (method: Method, self: unknown): unknown =>
    call(method, self, []) ?? null;
  const isFrameTag = (name: string): boolean =>
    FRAME_TAG[text(lower, name)] === true;
  const localPart = (name: string): string =>
    text(sliceText, name, [(call(lastIndexOf, name, [':']) as number) + 1]);
  const isLink = (node: unknown): boolean =>
    typeOf(node) === ELEMENT_NODE &&
    text(localName, node) === 'link' &&
    call(namespaceURI, node, []) === htmlNamespace;
  const isHint = (rel: string): boolean => {
    call(setAttribute, inertLink, ['rel', rel]);
    return call(matches, inertLink, [hintLinks]) === true;
  };
  const refuseHint = (element: unknown, name: string, value: string): void => {
    if (isLink(element) && text(lower, name) === 'rel' && isHint(value)) {
      refuse();
    }
  };
  const refuseHintAttribute = (
    element: unknown,
    attribute: unknown,
    value: string
  ): void => {
    if (element !== null && element !== undefined) {
      refuseHint(element, text(attributeName, attribute), value);
    }
  };
  const isTemplate = (element: unknown): boolean =>
    text(localName, element) === 'template' &&
    call(namespaceURI, element, []) === htmlNamespace;
  const each = (list: unknown, visit: (node: unknown) => void): void => {
    for (
      let index = (call(listLength, list, []) as number) - 1;
      index >= 0;
      index -= 1
    ) {
      visit(call(listItem, list, [index]));
    }
  };
  const contentOf = (node: unknown): unknown =>
    typeOf(node) === ELEMENT_NODE && isTemplate(node)
      ? call(templateContent, node, [])
      : node;
  // An explicit stack, since an artifact can nest templates deeper than the call stack.
  const findIn = (
    node: unknown,
    selector: string,
    visit: (element: unknown) => void
  ): void => {
    let pending: Scope | null = { node, next: null };
    const enter = (scope: unknown): void => {
      pending = { node: scope, next: pending };
    };
    const intoShadow = (element: unknown): void => {
      const shadow =
        call(weakGet, attachedRoots, [element]) ??
        call(openShadowRoot, element, []);
      if (shadow !== null && shadow !== undefined) {
        enter(shadow);
      }
    };
    while (pending !== null) {
      const root = contentOf(pending.node);
      pending = pending.next;
      const select = QUERY[typeOf(root)];
      if (select === undefined) {
        continue;
      }
      each(call(select, root, [selector]), visit);
      each(call(select, root, ['template']), (template) => {
        if (isTemplate(template)) {
          enter(template);
        }
      });
      if (typeOf(root) === ELEMENT_NODE) {
        intoShadow(root);
      }
      each(call(select, root, ['*']), intoShadow);
    }
  };
  const strip = (node: unknown): void =>
    findIn(node, STRIPPED, (element) => call(removeElement, element, []));
  const isHtml = (node: unknown): boolean => {
    const owner =
      typeOf(node) === DOCUMENT_NODE ? node : call(ownerDocument, node, []);
    return text(contentType, owner) === 'text/html';
  };
  const refuseBlockedIn = (
    context: unknown,
    html: string,
    owner: unknown = inert
  ): void => {
    const probe = call(importNode, owner, [context, false]);
    call(setInnerHTML, probe, [html]);
    findIn(probe, PROBED, refuse);
  };
  const empty = (node: unknown): void => {
    const root = contentOf(node);
    const clear = EMPTY[typeOf(root)];
    if (clear !== undefined) {
      call(clear, root, []);
    }
    if (root !== node) {
      call(EMPTY[ELEMENT_NODE] as Method, node, []);
    }
  };
  // Markup for a detached XML document cannot load anything yet; it is probed all the same
  // with the parser the call uses, then stripped where it landed, or emptied if that fails.
  const parsed = (
    target: unknown,
    context: unknown,
    html: string,
    parse: () => unknown,
    parser: unknown = isHtml(target) ? inert : inertXml
  ): unknown => {
    refuseBlockedIn(context, html, parser);
    if (isHtml(target)) {
      return parse();
    }
    const landing = nodeOrNull(parentNode, target) ?? target;
    const result = parse();
    try {
      strip(landing);
    } catch {
      empty(landing);
    }
    return result;
  };
  const markup = (value: unknown): string =>
    value === null ? '' : toText(value);
  const contain = (node: unknown): void => {
    if (typeOf(node) !== ELEMENT_NODE) {
      return;
    }
    try {
      if (call(matches, node, [STRIPPED]) === true) {
        call(removeElement, node, []);
      } else {
        strip(node);
      }
    } catch {
      call(removeElement, node, []);
    }
  };
  const observer = new MutationObserver((records) => {
    for (let index = 0; index < records.length; index += 1) {
      each(call(addedNodes, records[index], []), contain);
    }
  });
  const SUBTREE_CHILD_LIST = dictionary({ childList: true, subtree: true });
  const watch = (target: unknown): void => {
    call(observe, observer, [target, SUBTREE_CHILD_LIST]);
  };
  const wrap = (object: object, name: string, wrapper: Wrapper): void => {
    for (
      let proto: object | null = object;
      proto !== null;
      proto = prototypeOf(proto)
    ) {
      const original = describe(proto, name);
      if (original !== undefined) {
        define(proto, name, {
          value: wrapper(original.value),
          enumerable: original.enumerable === true,
          writable: false,
          configurable: false,
        });
      }
    }
  };
  const wrapAccessor = (
    proto: object,
    name: string,
    onGet: Wrapper,
    onSet: Wrapper
  ): void => {
    const original = accessor(proto, name);
    define(proto, name, {
      get: onGet(original.get as Method),
      set: onSet(original.set as Method),
      enumerable: original.enumerable === true,
      configurable: false,
    });
  };
  const same: Wrapper = (method) => method;
  const wrapSetter = (proto: object, name: string, wrapper: Wrapper): void =>
    wrapAccessor(proto, name, same, wrapper);
  const recordingGetter =
    (records: WeakMap<object, unknown>): Wrapper =>
    (get) =>
      function (this: unknown) {
        const value = call(get, this, []);
        call(weakSet, records, [value, this]);
        return value;
      };
  const stripResult: Wrapper = (original) =>
    function (this: unknown, ...args: unknown[]) {
      const result = call(original, this, args);
      if (result !== null && result !== undefined) {
        strip(result);
      }
      return result;
    };

  watch(live);
  wrap(
    Element.prototype,
    'attachShadow',
    (original) =>
      function (this: unknown, init: unknown) {
        const shadow = call(original, this, [init]);
        call(weakSet, attachedRoots, [this, shadow]);
        watch(shadow);
        return shadow;
      }
  );
  wrap(
    Document.prototype,
    'createElement',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const tag = toText(args[0]);
        if (isFrameTag(tag)) {
          refuse();
        }
        return call(original, this, args.length > 1 ? [tag, args[1]] : [tag]);
      }
  );
  wrap(
    Document.prototype,
    'createElementNS',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const space =
          args[0] === null || args[0] === undefined ? null : toText(args[0]);
        const name = toText(args[1]);
        if (space === htmlNamespace && FRAME_TAG[localPart(name)] === true) {
          refuse();
        }
        return call(
          original,
          this,
          args.length > 2 ? [space, name, args[2]] : [space, name]
        );
      }
  );
  wrap(
    DOMImplementation.prototype,
    'createDocument',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const space =
          args[0] === null || args[0] === undefined ? null : toText(args[0]);
        const name = args[1] === null ? '' : toText(args[1]);
        if (space === htmlNamespace && FRAME_TAG[localPart(name)] === true) {
          refuse();
        }
        return call(
          original,
          this,
          args.length > 2 ? [space, name, args[2]] : [space, name]
        );
      }
  );
  wrap(
    CustomElementRegistry.prototype,
    'define',
    (original) =>
      function (
        this: unknown,
        name: unknown,
        constructor: unknown,
        options: { extends?: unknown } | null | undefined
      ) {
        const extended =
          options === null || options === undefined
            ? undefined
            : options.extends;
        if (extended === undefined) {
          return call(original, this, [name, constructor]);
        }
        const tag = toText(extended);
        if (isFrameTag(tag)) {
          refuse();
        }
        return call(original, this, [
          name,
          constructor,
          dictionary({ extends: tag }),
        ]);
      }
  );
  const markupTargets: [object, (target: unknown) => unknown][] = [
    [Element.prototype, (target) => target],
    [ShadowRoot.prototype, (target) => call(shadowHost, target, [])],
  ];
  for (const [proto, contextOf] of markupTargets) {
    wrapSetter(
      proto,
      'innerHTML',
      (original) =>
        function (this: unknown, value: unknown) {
          const html = markup(value);
          parsed(this, contextOf(this), html, () =>
            call(original, this, [html])
          );
        }
    );
    // Both parse HTML even in an XML document, where an XML probe would read their markup otherwise.
    for (const name of ['setHTMLUnsafe', 'setHTML']) {
      if (describe(proto, name) !== undefined) {
        wrap(
          proto,
          name,
          (original) =>
            function (this: unknown, value: unknown, options: unknown) {
              const html = markup(value);
              return parsed(
                this,
                contextOf(this),
                html,
                () => call(original, this, [html, options]),
                inert
              );
            }
        );
      }
    }
  }
  wrapSetter(
    Element.prototype,
    'outerHTML',
    (original) =>
      function (this: unknown, value: unknown) {
        const html = markup(value);
        parsed(this, nodeOrNull(parentElement, this) ?? inertBody, html, () =>
          call(original, this, [html])
        );
      }
  );
  wrap(
    Element.prototype,
    'insertAdjacentHTML',
    (original) =>
      function (this: unknown, position: unknown, value: unknown) {
        const where = toText(position);
        const html = toText(value);
        const context =
          OUTSIDE[text(lower, where)] === true
            ? (nodeOrNull(parentElement, this) ?? inertBody)
            : this;
        return parsed(this, context, html, () =>
          call(original, this, [where, html])
        );
      }
  );
  wrap(
    live,
    'execCommand',
    (original) =>
      function (
        this: unknown,
        command: unknown,
        showUI: unknown,
        value: unknown
      ) {
        const name = toText(command);
        const html = value === undefined ? '' : toText(value);
        if (text(lower, name) === 'inserthtml') {
          refuseBlockedIn(inertBody, html);
        }
        return call(original, this, [name, showUI, html]);
      }
  );
  wrap(live, 'write', () => refuse);
  wrap(live, 'writeln', () => refuse);
  wrap(DOMParser.prototype, 'parseFromString', stripResult);
  wrap(Range.prototype, 'createContextualFragment', stripResult);
  if (typeof XSLTProcessor === 'function') {
    wrap(XSLTProcessor.prototype, 'transformToFragment', stripResult);
    wrap(XSLTProcessor.prototype, 'transformToDocument', stripResult);
  }
  for (const name of ['parseHTMLUnsafe', 'parseHTML']) {
    if (describe(Document, name) !== undefined) {
      wrap(
        Document,
        name,
        (original) =>
          function (this: unknown, value: unknown, options: unknown) {
            const html = markup(value);
            refuseBlockedIn(inertBody, html);
            return call(stripResult(original), this, [html, options]);
          }
      );
    }
  }

  const relSetter: Wrapper = (original) =>
    function (this: unknown, value: unknown) {
      const rel = toText(value);
      refuseHint(this, 'rel', rel);
      call(original, this, [rel]);
    };
  wrapSetter(HTMLLinkElement.prototype, 'rel', relSetter);
  wrapAccessor(
    HTMLLinkElement.prototype,
    'relList',
    recordingGetter(linkTokenLists),
    relSetter
  );
  const refuseHintToken = (list: unknown, token: string): void => {
    if (call(weakGet, linkTokenLists, [list]) !== undefined && isHint(token)) {
      refuse();
    }
  };
  wrap(
    DOMTokenList.prototype,
    'add',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        for (let index = 0; index < args.length; index += 1) {
          const token = toText(args[index]);
          refuseHintToken(this, token);
          call(original, this, [token]);
        }
      }
  );
  wrap(
    DOMTokenList.prototype,
    'toggle',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        const value = toText(args[0]);
        refuseHintToken(this, value);
        return call(
          original,
          this,
          args.length > 1 ? [value, args[1]] : [value]
        );
      }
  );
  wrap(
    DOMTokenList.prototype,
    'replace',
    (original) =>
      function (this: unknown, token: unknown, replacement: unknown) {
        const value = toText(token);
        const next = toText(replacement);
        refuseHintToken(this, next);
        return call(original, this, [value, next]);
      }
  );
  wrapSetter(
    DOMTokenList.prototype,
    'value',
    (original) =>
      function (this: unknown, value: unknown) {
        const tokens = toText(value);
        refuseHintToken(this, tokens);
        call(original, this, [tokens]);
      }
  );
  wrap(
    Element.prototype,
    'setAttribute',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        if (args.length < 2) {
          return call(original, this, args);
        }
        const key = toText(args[0]);
        const content = toText(args[1]);
        refuseHint(this, key, content);
        return call(original, this, [key, content]);
      }
  );
  wrap(
    Element.prototype,
    'setAttributeNS',
    (original) =>
      function (this: unknown, ...args: unknown[]) {
        if (args.length < SET_ATTRIBUTE_NS_ARITY) {
          return call(original, this, args);
        }
        const space =
          args[0] === null || args[0] === undefined ? null : toText(args[0]);
        const key = toText(args[1]);
        const content = toText(args[2]);
        refuseHint(this, localPart(key), content);
        return call(original, this, [space, key, content]);
      }
  );
  for (const name of ['setAttributeNode', 'setAttributeNodeNS']) {
    wrap(
      Element.prototype,
      name,
      (original) =>
        function (this: unknown, attribute: unknown) {
          refuseHintAttribute(this, attribute, text(attributeValue, attribute));
          return call(original, this, [attribute]);
        }
    );
  }
  wrapAccessor(
    Element.prototype,
    'attributes',
    recordingGetter(attributeMaps),
    same
  );
  for (const name of ['setNamedItem', 'setNamedItemNS']) {
    wrap(
      NamedNodeMap.prototype,
      name,
      (original) =>
        function (this: unknown, attribute: unknown) {
          refuseHintAttribute(
            call(weakGet, attributeMaps, [this]),
            attribute,
            text(attributeValue, attribute)
          );
          return call(original, this, [attribute]);
        }
    );
  }
  wrapSetter(
    Attr.prototype,
    'value',
    (original) =>
      function (this: unknown, value: unknown) {
        const content = toText(value);
        refuseHintAttribute(call(attributeOwner, this, []), this, content);
        call(original, this, [content]);
      }
  );
  for (const name of ['nodeValue', 'textContent']) {
    wrapSetter(
      Node.prototype,
      name,
      (original) =>
        function (this: unknown, value: unknown) {
          if (typeOf(this) !== ATTRIBUTE_NODE) {
            call(original, this, [value]);
            return;
          }
          const content = markup(value);
          refuseHintAttribute(call(attributeOwner, this, []), this, content);
          call(original, this, [content]);
        }
    );
  }
}

/**
 * The first script of every scripted render. It removes the WebRTC constructors, which
 * `connect-src` does not govern, keeps the artifact from creating a frame whose fresh realm
 * would still have them, and refuses resource hint links, which `connect-src` does not govern
 * either. It is a best-effort blocklist of the APIs it knows. Scripts-off renders need none of
 * it: no artifact script runs in them.
 */
export const CONTAINMENT_PRELUDE = `(${containmentPrelude.toString()})(${JSON.stringify(PRELUDE_CONSTANTS)});`;
