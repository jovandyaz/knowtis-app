const WEBRTC_GLOBALS = [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'RTCSessionDescription',
  'RTCIceCandidate',
  'RTCRtpSender',
  'RTCRtpReceiver',
];
const FRAME_TAGS = ['iframe', 'frame', 'object', 'embed'];
const DECLARATIVE_SHADOW_ROOTS =
  'template[shadowrootmode], template[shadowroot]';
const OUTSIDE_POSITIONS = ['beforebegin', 'afterend'];

function lookup(keys: readonly string[]): string {
  return `Object.assign(Object.create(null), ${JSON.stringify(Object.fromEntries(keys.map((key) => [key, true])))})`;
}

// A frame's about:blank document has a realm of its own, with its own
// RTCPeerConnection, reachable as soon as the frame is inserted and before any
// MutationObserver runs. So every API that makes elements from a tag name or from
// markup refuses frames, or removes them from a tree no frame can load in yet. A
// closed shadow root is only reachable from attachShadow, so markup may not declare one.
/**
 * The first script of every scripted render. It removes the WebRTC constructors, which
 * `connect-src` does not govern, and keeps the artifact from creating a frame whose fresh realm
 * would still have them. Scripts-off renders need neither: no artifact script runs in them.
 */
export const CONTAINMENT_PRELUDE = `(() => {
  const apply = Reflect.apply;
  const describe = Object.getOwnPropertyDescriptor;
  const define = Object.defineProperty;
  const prototypeOf = Object.getPrototypeOf;
  const toText = String;
  const SecurityError = DOMException;
  const refuse = () => {
    throw new SecurityError('Knowtis artifacts cannot open connections or frames.', 'SecurityError');
  };
  for (const name of ${JSON.stringify(WEBRTC_GLOBALS)}) {
    delete window[name];
    if (name in window) {
      define(window, name, { get: refuse, configurable: false });
    }
  }

  const live = document;
  const FRAME_TAG = ${lookup(FRAME_TAGS)};
  const OUTSIDE = ${lookup(OUTSIDE_POSITIONS)};
  const FRAMES = ${JSON.stringify(FRAME_TAGS.join(', '))};
  const PROBED = FRAMES + ', noscript, ' + ${JSON.stringify(DECLARATIVE_SHADOW_ROOTS)};
  const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
  const getter = (proto, name) => describe(proto, name).get;
  const lower = String.prototype.toLowerCase;
  const lastIndexOf = String.prototype.lastIndexOf;
  const sliceText = String.prototype.slice;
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
  const attachedRoots = new WeakMap();
  const rootOf = WeakMap.prototype.get;
  const keepRoot = WeakMap.prototype.set;
  const observe = MutationObserver.prototype.observe;
  const listLength = getter(NodeList.prototype, 'length');
  const listItem = NodeList.prototype.item;
  const addedNodes = getter(MutationRecord.prototype, 'addedNodes');
  const removeElement = Element.prototype.remove;
  const matches = Element.prototype.matches;
  const importNode = Document.prototype.importNode;
  const createElement = Document.prototype.createElement;
  const setInnerHTML = describe(Element.prototype, 'innerHTML').set;
  const QUERY = Object.assign(Object.create(null), {
    1: Element.prototype.querySelectorAll,
    9: Document.prototype.querySelectorAll,
    11: DocumentFragment.prototype.querySelectorAll,
  });
  const inert = apply(DOMImplementation.prototype.createHTMLDocument, live.implementation, ['']);
  const inertBody = apply(createElement, inert, ['body']);

  const isFrameTag = (name) => FRAME_TAG[apply(lower, name, [])] === true;
  const isTemplate = (element) =>
    apply(localName, element, []) === 'template' && apply(namespaceURI, element, []) === HTML_NAMESPACE;
  const each = (list, visit) => {
    for (let index = apply(listLength, list, []) - 1; index >= 0; index -= 1) {
      visit(apply(listItem, list, [index]));
    }
  };
  const findIn = (node, selector, visit) => {
    const root = apply(nodeType, node, []) === 1 && isTemplate(node) ? apply(templateContent, node, []) : node;
    const select = QUERY[apply(nodeType, root, [])];
    if (select === undefined) {
      return;
    }
    each(apply(select, root, [selector]), visit);
    each(apply(select, root, ['template']), (template) => {
      if (isTemplate(template)) {
        findIn(template, selector, visit);
      }
    });
    const intoShadow = (element) => {
      const shadow = apply(rootOf, attachedRoots, [element]) ?? apply(openShadowRoot, element, []);
      if (shadow !== null && shadow !== undefined) {
        findIn(shadow, selector, visit);
      }
    };
    if (apply(nodeType, root, []) === 1) {
      intoShadow(root);
    }
    each(apply(select, root, ['*']), intoShadow);
  };
  const strip = (node) => findIn(node, FRAMES, (element) => apply(removeElement, element, []));
  const isHtml = (node) => {
    const owner = apply(nodeType, node, []) === 9 ? node : apply(ownerDocument, node, []);
    return apply(contentType, owner, []) === 'text/html';
  };
  const refuseFramesIn = (context, html) => {
    const probe = apply(importNode, inert, [context, false]);
    apply(setInnerHTML, probe, [html]);
    findIn(probe, PROBED, refuse);
  };
  const parsed = (target, context, html, parse) => {
    if (isHtml(target)) {
      refuseFramesIn(context, html);
      return parse();
    }
    const result = parse();
    strip(apply(parentNode, target, []) ?? target);
    return result;
  };
  const markup = (value) => (value === null ? '' : toText(value));
  const observer = new MutationObserver((records) => {
    for (let index = 0; index < records.length; index += 1) {
      each(apply(addedNodes, records[index], []), (node) => {
        if (apply(nodeType, node, []) !== 1) {
          return;
        }
        if (apply(matches, node, [FRAMES])) {
          apply(removeElement, node, []);
        } else {
          strip(node);
        }
      });
    }
  });
  const watch = (target) => apply(observe, observer, [target, { childList: true, subtree: true }]);
  const owners = (object, name) => {
    const found = [];
    for (let proto = object; proto !== null; proto = prototypeOf(proto)) {
      if (describe(proto, name) !== undefined) {
        found[found.length] = proto;
      }
    }
    return found;
  };
  const wrap = (object, name, wrapper) => {
    for (const proto of owners(object, name)) {
      const original = describe(proto, name);
      define(proto, name, { value: wrapper(original.value), enumerable: original.enumerable, writable: false, configurable: false });
    }
  };
  const wrapSetter = (proto, name, wrapper) => {
    const original = describe(proto, name);
    define(proto, name, { get: original.get, set: wrapper(original.set), enumerable: original.enumerable, configurable: false });
  };
  const stripResult = (original) => function () {
    const result = apply(original, this, arguments);
    if (result !== null && result !== undefined) {
      strip(result);
    }
    return result;
  };

  watch(live);
  wrap(Element.prototype, 'attachShadow', (original) => function (init) {
    const shadow = apply(original, this, [init]);
    apply(keepRoot, attachedRoots, [this, shadow]);
    watch(shadow);
    return shadow;
  });
  wrap(Document.prototype, 'createElement', (original) => function (name, options) {
    const tag = toText(name);
    if (isFrameTag(tag)) {
      refuse();
    }
    return apply(original, this, arguments.length > 1 ? [tag, options] : [tag]);
  });
  wrap(Document.prototype, 'createElementNS', (original) => function (namespace, qualifiedName, options) {
    const space = namespace === null || namespace === undefined ? null : toText(namespace);
    const name = toText(qualifiedName);
    if (space === HTML_NAMESPACE && FRAME_TAG[apply(sliceText, name, [apply(lastIndexOf, name, [':']) + 1])] === true) {
      refuse();
    }
    return apply(original, this, arguments.length > 2 ? [space, name, options] : [space, name]);
  });
  wrap(CustomElementRegistry.prototype, 'define', (original) => function (name, constructor, options) {
    const extended = options === null || options === undefined ? undefined : options.extends;
    if (extended === undefined) {
      return apply(original, this, [name, constructor]);
    }
    const tag = toText(extended);
    if (isFrameTag(tag)) {
      refuse();
    }
    return apply(original, this, [name, constructor, { extends: tag }]);
  });
  for (const [proto, contextOf] of [
    [Element.prototype, (target) => target],
    [ShadowRoot.prototype, (target) => apply(shadowHost, target, [])],
  ]) {
    wrapSetter(proto, 'innerHTML', (original) => function (value) {
      const html = markup(value);
      parsed(this, contextOf(this), html, () => apply(original, this, [html]));
    });
    if (describe(proto, 'setHTMLUnsafe') !== undefined) {
      wrap(proto, 'setHTMLUnsafe', (original) => function (value, options) {
        const html = markup(value);
        return parsed(this, contextOf(this), html, () => apply(original, this, [html, options]));
      });
    }
  }
  wrapSetter(Element.prototype, 'outerHTML', (original) => function (value) {
    const html = markup(value);
    parsed(this, apply(parentElement, this, []) ?? inertBody, html, () => apply(original, this, [html]));
  });
  wrap(Element.prototype, 'insertAdjacentHTML', (original) => function (position, value) {
    const where = toText(position);
    const html = toText(value);
    const context = OUTSIDE[apply(lower, where, [])] === true ? (apply(parentElement, this, []) ?? inertBody) : this;
    return parsed(this, context, html, () => apply(original, this, [where, html]));
  });
  wrap(live, 'execCommand', (original) => function (command, showUI, value) {
    const name = toText(command);
    const text = value === undefined ? '' : toText(value);
    if (apply(lower, name, []) === 'inserthtml') {
      refuseFramesIn(inertBody, text);
    }
    return apply(original, this, [name, showUI, text]);
  });
  wrap(live, 'write', () => refuse);
  wrap(live, 'writeln', () => refuse);
  wrap(DOMParser.prototype, 'parseFromString', stripResult);
  wrap(Range.prototype, 'createContextualFragment', stripResult);
  if (typeof XSLTProcessor === 'function') {
    wrap(XSLTProcessor.prototype, 'transformToFragment', stripResult);
    wrap(XSLTProcessor.prototype, 'transformToDocument', stripResult);
  }
  if (describe(Document, 'parseHTMLUnsafe') !== undefined) {
    wrap(Document, 'parseHTMLUnsafe', (original) => function (value, options) {
      const html = markup(value);
      refuseFramesIn(inertBody, html);
      return apply(stripResult(original), this, [html, options]);
    });
  }

})();`;
