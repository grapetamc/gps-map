'use strict';

const runtimePath = './vendor/pyodide/';
let parser;

async function loadParser() {
  importScripts(runtimePath + 'pyodide.js');
  const python = await loadPyodide({indexURL: runtimePath});
  const response = await fetch('./kml.py');
  if (!response.ok) throw new Error('KML パーサーを読み込めませんでした。');
  python.FS.writeFile('/home/pyodide/kml.py', await response.text());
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
