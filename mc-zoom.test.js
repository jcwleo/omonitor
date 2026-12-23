import { expect, test } from 'bun:test';

// Exercise the dashboard's first render before the client connects, including saved device settings.
const source = await Bun.file(new URL('./Mission Control.dc.html', import.meta.url)).text();
const [, script] = source.match(/<script [^>]*data-dc-script[^>]*>([\s\S]*?)<\/script>/);
const dashboard = new Function('DCLogic', 'React', 'window', 'location', 'navigator', 'localStorage', `${script}\nreturn Component;`);

function device(saved) {
  const data = new Map([['mc.zoom', saved]]);
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, String(value)) };
  class Logic {
    props = {};
    setState(patch, done) { Object.assign(this.state, patch); done?.(); }
  }
  return (innerWidth) => {
    const Component = dashboard(Logic, { createRef: () => ({ current: null }) }, { innerWidth }, { hostname: 'localhost' }, {}, storage);
    return new Component();
  };
}

test('saved zoom reflows the dashboard at the scaled phone and desktop boundaries', () => {
  const open = device('120');
  expect(open(839).renderVals().isPhone).toBe(true);
  expect(open(840).layout()).toBe('tablet');
  expect(open(1319).layout()).toBe('tablet');
  expect(open(1320).layout()).toBe('desktop');
  expect(open(1320).renderVals().zoomScale).toBe(1.2);
});

test('every five-percent zoom level from 80% to 150% survives reopening', () => {
  for (let percent = 80; percent <= 150; percent += 5) {
    expect(device(String(percent))(1024).renderVals().zoomScale).toBe(percent / 100);
  }
});

test('zoom and reset survive reopening on one device without affecting another', () => {
  const open = device('invalid');
  const button = { closest: () => null, getBoundingClientRect: () => ({ top: 0 }) };
  const app = open(1024);
  expect(app.renderVals().zoomScale).toBe(1);
  app.setZoom(90, button);
  expect(app.layout()).toBe('desktop');
  expect(open(1024).layout()).toBe('desktop');
  expect(device()(1024).layout()).toBe('tablet');
  app.setZoom(100, button);
  expect(open(1024).layout()).toBe('tablet');
});
