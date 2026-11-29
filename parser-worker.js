'use strict';

const runtimePath = new URL('./vendor/pyodide/', self.location.href).href;
const parserUrl = new URL('./kml.py', self.location.href);
let parser;

async function retryLoad(load) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await load();
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
}

async function loadParser() {
  const [python, source] = await Promise.all([
    retryLoad(async () => {
      if (!self.loadPyodide) importScripts(runtimePath + 'pyodide.js');
      return loadPyodide({indexURL: runtimePath});
    }),
    retryLoad(async () => {
      const response = await fetch(parserUrl);
      if (!response.ok) throw new Error(`KML パーサーを読み込めませんでした (HTTP ${response.status})。`);
      return response.text();
    }),
  ]);
  python.FS.writeFile('/home/pyodide/kml.py', source);
  return python.runPython(`
import json
from kml import read_kml

def parse_file(raw, name):
    try:
        return json.dumps({"route": read_kml(raw.to_bytes(), name)})
    except ValueError as error:
        return json.dumps({"error": str(error)})

parse_file
`);
}

self.onmessage = async ({data: {id, buffer, name}}) => {
  try {
    parser ||= loadParser().catch(error => {
      parser = null;
      throw error;
    });
    const parse = await parser;
    self.postMessage({id, ...JSON.parse(parse(new Uint8Array(buffer), name))});
  } catch (error) {
    console.error(error);
    self.postMessage({id, error: 'KML パーサーの実行に失敗しました。再度読み込んでください。'});
  }
};
