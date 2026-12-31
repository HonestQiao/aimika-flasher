'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULTS = {
  mode: 'snap',
  ipePath: '',
  hexPath: '',
  port: '',
  baud: 115200,
  waitAn1: true,
};

function loadSettings(dir, fsApi = fs) {
  const file = path.join(dir, 'settings.json');
  try {
    const data = JSON.parse(fsApi.readFileSync(file, 'utf8'));
    return { ...DEFAULTS, ...data };
  } catch (_) {
    return { ...DEFAULTS };
  }
}

function saveSettings(dir, patch, fsApi = fs) {
  const cur = loadSettings(dir, fsApi);
  const next = { ...cur, ...patch };
  fsApi.mkdirSync(dir, { recursive: true });
  fsApi.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

module.exports = { DEFAULTS, loadSettings, saveSettings };
