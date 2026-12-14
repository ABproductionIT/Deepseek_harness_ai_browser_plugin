import { apply } from '../plugin/index.js';

const definitions = new Map();
const ctx = {
  tools: {
    register(definition) {
      definitions.set(definition.name, definition);
      return () => definitions.delete(definition.name);
    },
  },
};

const endpoint = process.env.BROWSERD_ENDPOINT ?? `http://127.0.0.1:${process.env.BROWSERD_PORT ?? 9333}`;
const info = apply(ctx, { endpoint });
console.log('registered:', info.tools.length, info.tools.join(', '));

const signal = new AbortController().signal;
const tabs = await definitions.get('browser_tabs').execute({}, { signal });
console.log('tabs:', tabs.tabs.length, tabs.chrome.chrome?.browser);

const tabsOut = definitions.get('browser_tabs').output.render({}, tabs);
console.log('render type:', tabsOut[0].type, tabsOut[0].text.slice(0, 120));

const source = await definitions.get('browser_source').execute({ format: 'html', maxChars: 300 }, { signal });
console.log('source:', source.path, source.chars);
console.log(source.text.slice(0, 300));

const shot = await definitions.get('browser_screenshot').execute({}, { signal });
console.log('shot:', shot.path, shot.bytes);

process.exit(0);
