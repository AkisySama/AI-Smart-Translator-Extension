const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function background(getAiResponse) {
  const context = vm.createContext({getAiResponse, chrome: {
    storage: {local: {get: async () => ({apiKey: 'test-key'})}},
    runtime: {onMessage: {addListener() {}}, onConnect: {addListener() {}}},
  }});
  vm.runInContext(read('background.js').replace(/^import .*\n/, ''), context);
  return context;
}

test('polished prompts stream in English natural language, strip wrappers, raise temperature on retry, and cache until regenerated', async () => {
  const temperatures = [];
  const app = background(async (url, key, model, system, user, onDelta, options) => {
    temperatures.push(options?.temperature);
    assert.match(system, /英文自然语言/);
    assert.equal(user, '一只猫');
    ['Prompt: "A ginger cat ', 'curls up on a sunlit windowsill."'].forEach(onDelta);
    return 'Prompt: "A ginger cat curls up on a sunlit windowsill."';
  });
  const updates = [];
  const result = await app.handlePromptPolish('  一只猫 ', data => updates.push(data.prompt));
  assert.equal(result.prompt, 'A ginger cat curls up on a sunlit windowsill.');
  assert.equal(result.done, true);
  assert.equal(updates.at(-1), 'A ginger cat curls up on a sunlit windowsill.');
  await app.handlePromptPolish('一只猫');
  assert.equal(temperatures.length, 1);
  await app.handlePromptPolish('一只猫', null, true);
  assert.deepEqual(temperatures, [0.7, 0.85]);
  assert.equal(app.cleanPolishedPrompt('```plain-text\nPrompt: A red fox in snow.\n```'), 'A red fox in snow.');
  assert.equal(app.cleanPolishedPrompt('**提示词：** “一只橘猫”'), '一只橘猫');
  assert.equal(app.cleanPolishedPrompt('**Prompt:** A red fox in snow.'), 'A red fox in snow.');
  await assert.rejects(app.handlePromptPolish(''));
});

class Element {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.dataset = {}; this.style = {}; this.listeners = {};
    this.className = ''; this.textContent = '';
    this.classList = {
      add: (...names) => { this.className += ' ' + names.join(' '); },
      remove: (...names) => { this.className = this.className.split(' ').filter(x => !names.includes(x)).join(' '); },
      toggle: (name, on) => on ? this.classList.add(name) : this.classList.remove(name),
    };
  }
  get isConnected() { return this.tagName === 'body' || !!this.parent?.isConnected; }
  append(...items) { items.forEach(item => this.appendChild(item)); }
  appendChild(item) { item.parent = this; this.children.push(item); return item; }
  replaceChildren(...items) { this.children.forEach(item => item.parent = null); this.children = []; this.append(...items); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null; }
  contains(target) { return this === target || this.children.some(child => child.contains(target)); }
  matches(selector) { return this.className.split(' ').includes(selector.slice(1)); }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(event, fn) { this.listeners[event] = fn; }
  setAttribute(name, value) { this[name] = value; }
  getBoundingClientRect() { return {left: 20, top: 20, right: 340, bottom: 320, width: 320, height: 300}; }
}

function content({execCommand = () => false, clipboard = null, enablePromptPolish = false} = {}) {
  const body = new Element('body');
  const ports = [];
  const docListeners = {};
  let selectionText = '';
  let storageChanged = null;
  const document = {body, activeElement: null, execCommand,
    addEventListener(event, fn) { docListeners[event] = fn; }, removeEventListener() {},
    createElement: tag => {
      const el = new Element(tag);
      el.select = () => {};
      return el;
    }};
  const connect = () => {
    const port = {sent: [], closed: false, onMessage: {addListener(fn) { port.receive = fn; }},
      onDisconnect: {addListener(fn) { port.disconnected = fn; }},
      postMessage(message) { port.sent.push(message); }, disconnect() { this.closed = true; }};
    ports.push(port);
    return port;
  };
  const storage = {
    local: {get(_keys, cb) { cb({enablePromptPolish}); }},
    onChanged: {addListener(fn) { storageChanged = fn; }},
  };
  const context = vm.createContext({document, setTimeout, clearTimeout,
    navigator: clipboard ? {clipboard} : {},
    InputEvent: class { constructor(type, init) { Object.assign(this, {type}, init); } },
    window: {innerHeight: 800, innerWidth: 1000, scrollX: 0, scrollY: 0, matchMedia: () => ({matches: true}),
      getSelection: () => ({toString: () => selectionText})},
    chrome: {runtime: {connect}, storage}});
  vm.runInContext(read('content/content.js'), context);
  return {context, document, docListeners, body, ports,
    setSelection: text => { selectionText = text; },
    setPromptPolishEnabled: enabled => storageChanged?.({enablePromptPolish: {newValue: enabled}}, 'local')};
}

const buttons = popup => popup.querySelectorAll('.ai-prompt-action');

test('Chinese and English passages are polishable, URLs and numbers are not', () => {
  const {context} = content();
  assert.equal(context.isPolishable('赛博朋克城市夜景'), true);
  assert.equal(context.isPolishable('a cat on a sofa'), true);
  assert.equal(context.isPolishable('https://example.com/a'), false);
  assert.equal(context.isPolishable('12345'), false);
  assert.equal(context.isEnglishForTranslation('赛博朋克城市夜景'), false);
});

test('a polished prompt streams into the card and can replace the selected field text', () => {
  const {context, document, body, ports} = content();
  const field = new Element('TEXTAREA');
  Object.assign(field, {value: 'draw: 一只猫 now', selectionStart: 6, selectionEnd: 10, events: [],
    focus() {}, dispatchEvent(event) { this.events.push(event); },
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    setRangeText(text, s, e) { this.value = this.value.slice(0, s) + text + this.value.slice(e); }});
  body.appendChild(field);
  document.activeElement = field;
  const target = context.getEditableSelection();

  context.requestPromptPolish(target.text.trim(), 10, 10, target);
  assert.deepEqual({...ports[0].sent[0]}, {action: 'polishPrompt', text: '一只猫', forceRefresh: false});
  ports[0].receive({type: 'progress', data: {type: 'prompt', prompt: '一只橘猫'}});
  const popup = body.querySelector('.ai-translator-popup');
  assert.equal(popup.querySelector('.ai-prompt-text').textContent, '一只橘猫');
  assert.equal(buttons(popup).every(button => button.disabled), true);

  ports[0].receive({type: 'result', data: {type: 'prompt', prompt: '一只橘猫在窗台上晒太阳', done: true}});
  const [replace, , regenerate] = buttons(popup);
  assert.equal(replace.disabled, false);

  regenerate.listeners.click({preventDefault() {}, stopPropagation() {}});
  assert.equal(ports[1].sent[0].forceRefresh, true);
  ports[1].receive({type: 'result', data: {type: 'prompt', prompt: '窗台上的橘猫', done: true}});
  buttons(popup)[0].listeners.click({preventDefault() {}, stopPropagation() {}});
  assert.equal(field.value, 'draw: 窗台上的橘猫 now');
  assert.equal(popup.isConnected, false);
});

test('page selections get a copy-only card and errors offer a retry', () => {
  const {context, body, ports} = content();
  context.requestPromptPolish('a cat', 10, 10);
  ports[0].receive({type: 'error', error: '鉴权失败'});
  const popup = body.querySelector('.ai-translator-popup');
  assert.equal(popup.querySelector('.ai-error').textContent, '鉴权失败');
  popup.querySelector('.ai-related-word').listeners.click();
  ports[1].receive({type: 'result', data: {type: 'prompt', prompt: 'A ginger cat naps on a sunny windowsill.'}});
  assert.deepEqual(buttons(popup).map(button => button.textContent), ['复制', '重新生成']);
});

test('prompt polish icon is disabled by default and reacts live to storage changes', () => {
  const {document, docListeners, body, setSelection, setPromptPolishEnabled} = content();

  setSelection('赛博朋克城市夜景');
  docListeners.mouseup({target: body, pageX: 40, pageY: 40});
  assert.equal(body.querySelectorAll('.ai-translator-trigger-icon').length, 0);

  setSelection('a cat on a sofa');
  docListeners.mouseup({target: body, pageX: 40, pageY: 40});
  let icons = body.querySelectorAll('.ai-translator-trigger-icon');
  assert.equal(icons.length, 1);
  assert.equal(icons[0].matches('.ai-translator-trigger-icon--polish'), false);

  const field = new Element('TEXTAREA');
  Object.assign(field, {value: '一只猫', selectionStart: 0, selectionEnd: 3,
    getBoundingClientRect: () => ({left: 20, top: 20, right: 200, bottom: 60, width: 180, height: 40})});
  body.appendChild(field);
  document.activeElement = field;
  docListeners.keyup({key: 'ArrowRight'});
  icons = body.querySelectorAll('.ai-translator-trigger-icon');
  assert.equal(icons.length, 1);
  assert.equal(icons[0].matches('.ai-translator-trigger-icon--to-english'), true);

  setPromptPolishEnabled(true);
  document.activeElement = null;
  setSelection('赛博朋克城市夜景');
  docListeners.mouseup({target: body, pageX: 60, pageY: 60});
  icons = body.querySelectorAll('.ai-translator-trigger-icon');
  assert.equal(icons.length, 1);
  assert.equal(icons[0].matches('.ai-translator-trigger-icon--polish'), true);

  setPromptPolishEnabled(false);
  assert.equal(body.querySelectorAll('.ai-translator-trigger-icon--polish').length, 0);
});

test('keyboard selection keeps single-char Chinese translation and clamps side-by-side icons inside viewport', () => {
  const {document, docListeners, body} = content({enablePromptPolish: true});
  const field = new Element('TEXTAREA');
  Object.assign(field, {value: '猫和狗', selectionStart: 0, selectionEnd: 1,
    getBoundingClientRect: () => ({left: 880, top: 750, right: 995, bottom: 790, width: 115, height: 40})});
  body.appendChild(field);
  document.activeElement = field;

  docListeners.keyup({key: 'ArrowRight'});
  let icons = body.querySelectorAll('.ai-translator-trigger-icon');
  assert.equal(icons.length, 1);
  assert.equal(icons[0].matches('.ai-translator-trigger-icon--to-english'), true);

  field.selectionEnd = 3;
  docListeners.keyup({key: 'ArrowRight'});
  icons = body.querySelectorAll('.ai-translator-trigger-icon');
  assert.equal(icons.length, 2);
  const lefts = icons.map(icon => parseFloat(icon.style.left));
  assert.equal(lefts[1] - lefts[0], 40);
  assert.ok(lefts[1] + 32 <= 992);
  assert.ok(parseFloat(icons[0].style.top) + 32 <= 792);
});

test('pinned prompt popup stays independent, clamps into viewport, handles edited source and close disconnects stream', async () => {
  const {context, document, body, ports} = content({execCommand: (cmd) => cmd === 'copy'});
  const field = new Element('TEXTAREA');
  Object.assign(field, {value: '一只猫', selectionStart: 0, selectionEnd: 3, focus() {},
    setSelectionRange() {}, setRangeText() {}, dispatchEvent() {}});
  body.appendChild(field);
  document.activeElement = field;
  const target = context.getEditableSelection();

  context.requestPromptPolish('一只猫', 900, 700, target);
  const firstPopup = body.querySelectorAll('.ai-translator-popup')[0];
  firstPopup.getBoundingClientRect = () => ({left: 900, top: 700, right: 1280, bottom: 1000, width: 380, height: 300});
  ports[0].receive({type: 'result', data: {type: 'prompt', prompt: '窗台上的橘猫', done: true}});
  assert.equal(firstPopup.style.left, '612px');
  assert.equal(firstPopup.style.top, '492px');

  field.value = '两只猫';
  const [replaceBtn, copyBtn] = buttons(firstPopup);
  replaceBtn.listeners.click({preventDefault() {}, stopPropagation() {}});
  assert.equal(replaceBtn.textContent, '原文已改动');
  assert.equal(replaceBtn.disabled, true);

  copyBtn.listeners.click({preventDefault() {}, stopPropagation() {}});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copyBtn.textContent, '已复制');
  clearTimeout(copyBtn._copyTimer);

  context.setPopupPinMode(firstPopup, 'viewport');
  context.requestPromptPolish('a fox', 20, 20);
  const secondPopup = body.querySelectorAll('.ai-translator-popup')[1];
  ports[1].receive({type: 'progress', data: {type: 'prompt', prompt: 'A red fox'}});
  assert.equal(firstPopup.isConnected, true);
  secondPopup.querySelector('.ai-close-btn').listeners.click({preventDefault() {}, stopPropagation() {}});
  assert.equal(secondPopup.isConnected, false);
  assert.equal(ports[1].closed, true);
  assert.equal(firstPopup.isConnected, true);
  assert.equal(firstPopup.querySelector('.ai-prompt-text').textContent, '窗台上的橘猫');
});
