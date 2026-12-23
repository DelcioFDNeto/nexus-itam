// scripts/updateProjectsFromAudit.js
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

let refreshedOnce = false;

function findFirebaseConfigPath() {
  const candidates = [
    path.join(os.homedir(), '.config', 'configstore', 'firebase-tools.json'),
    'C:/Users/ShinerayADM/.config/configstore/firebase-tools.json',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function refreshFirebaseToken() {
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npx.cmd firebase-tools projects:list --non-interactive'], {
      stdio: 'ignore',
    });
  } else {
    execFileSync('npx', ['firebase-tools', 'projects:list', '--non-interactive'], {
      stdio: 'ignore',
    });
  }
  refreshedOnce = true;
}

function getGoogleAccessToken(forceRefresh = false) {
  const configPath = findFirebaseConfigPath();
  if (!configPath) {
    throw new Error('Arquivo firebase-tools.json não encontrado. Faça login com "npx firebase-tools login".');
  }
  let config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const expiresAt = Number(config.tokens?.expires_at || 0);
  const expired = !expiresAt || Date.now() >= expiresAt - 60_000;

  if ((forceRefresh || expired) && !refreshedOnce) {
    refreshFirebaseToken();
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }

  const token = config.tokens?.access_token;
  if (!token) {
    throw new Error('Token de acesso não encontrado em firebase-tools.json.');
  }
  return token;
}

async function fetchWithAutoRefresh(url, init = {}) {
  const run = (token) =>
    fetch(url, {
      ...init,
      headers: {
        ...(init.headers || {}),
        Authorization: `Bearer ${token}`,
      },
    });

  let res = await run(getGoogleAccessToken(false));
  if (res.status === 401 && !refreshedOnce) {
    res = await run(getGoogleAccessToken(true));
  }
  return res;
}

export async function getProjectDoc(projectId) {
  const url = `https://firestore.googleapis.com/v1/projects/itam-nexus/databases/(default)/documents/projects/${projectId}`;
  const res = await fetchWithAutoRefresh(url);
  if (!res.ok) {
    if (res.status === 404) return null;
    const body = await res.text().catch(() => '');
    throw new Error(`Erro ao buscar projeto ${projectId} (${res.status}): ${body || res.statusText}`);
  }
  return await res.json();
}

export async function patchProjectDoc(projectId, updates) {
  const existing = await getProjectDoc(projectId);
  if (!existing) {
    throw new Error(`Projeto ${projectId} não existe para atualização.`);
  }

  const existingFields = existing.fields || {};
  const currentChangelogs = (existingFields.changelog?.arrayValue?.values || []).map((v) => v.stringValue);

  const newChangelogList = [...currentChangelogs];
  if (updates.newChangelogEntry) {
    const entryPrefix = updates.newChangelogEntry.split(':')[0].trim();
    const filtered = newChangelogList.filter((entry) => !entry.startsWith(`${entryPrefix}:`));
    filtered.push(updates.newChangelogEntry);
    newChangelogList.length = 0;
    newChangelogList.push(...filtered);
  }

  const rawExistingProgress = Number(
    existingFields.progress?.integerValue ?? existingFields.progress?.doubleValue ?? existingFields.progress?.stringValue ?? 0
  );
  const progressInt = Math.max(0, Math.min(100, Math.round(Number(updates.progress ?? rawExistingProgress) || 0)));

  const fieldPaths = ['updatedAt', 'progress'];
  const fields = {
    updatedAt: { stringValue: new Date().toISOString() },
    progress: { integerValue: String(progressInt) },
  };

  if (updates.version) {
    fieldPaths.push('version');
    fields.version = { stringValue: updates.version };
  }
  if (updates.status) {
    fieldPaths.push('status');
    fields.status = { stringValue: updates.status };
  }
  if (updates.priority) {
    fieldPaths.push('priority');
    fields.priority = { stringValue: updates.priority };
  }
  if (updates.category) {
    fieldPaths.push('category');
    fields.category = { stringValue: updates.category };
  }
  if (updates.deadline) {
    fieldPaths.push('deadline');
    fields.deadline = { stringValue: updates.deadline };
  }
  if (updates.liveUrl) {
    fieldPaths.push('liveUrl');
    fields.liveUrl = { stringValue: updates.liveUrl };
  }
  if (updates.description) {
    fieldPaths.push('description');
    fields.description = { stringValue: updates.description };
  }
  if (updates.leader) {
    fieldPaths.push('leader');
    fields.leader = { stringValue: updates.leader };
  }
  if (updates.newChangelogEntry) {
    fieldPaths.push('changelog');
    fields.changelog = {
      arrayValue: {
        values: newChangelogList.map((str) => ({ stringValue: str })),
      },
    };
  }

  const queryParams = fieldPaths.map((p) => `updateMask.fieldPaths=${encodeURIComponent(p)}`).join('&');
  const patchUrl = `https://firestore.googleapis.com/v1/projects/itam-nexus/databases/(default)/documents/projects/${projectId}?${queryParams}`;

  const res = await fetchWithAutoRefresh(patchUrl, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Falha no PATCH do projeto ${projectId} (${res.status}): ${errText}`);
  }

  return await res.json();
}

export async function createProjectDoc(projectId, data) {
  const url = `https://firestore.googleapis.com/v1/projects/itam-nexus/databases/(default)/documents/projects?documentId=${projectId}`;

  const changelogValues = (data.changelog || []).map((str) => ({ stringValue: str }));
  if (data.newChangelogEntry) {
    changelogValues.push({ stringValue: data.newChangelogEntry });
  }

  const fields = {
    name: { stringValue: data.name },
    description: { stringValue: data.description || '' },
    category: { stringValue: data.category || 'Geral' },
    version: { stringValue: data.version || '1.0.0' },
    status: { stringValue: data.status || 'Em Andamento' },
    progress: { integerValue: String(Math.round(Number(data.progress) || 50)) },
    priority: { stringValue: data.priority || 'Média' },
    leader: { stringValue: data.leader || 'Délcio Farias' },
    deadline: { stringValue: data.deadline || '2026-12-31' },
    tenantId: { stringValue: data.tenantId || 'tenant-ap3htf6' },
    createdAt: { stringValue: new Date().toISOString() },
    updatedAt: { stringValue: new Date().toISOString() },
    changelog: { arrayValue: { values: changelogValues } },
  };
  if (data.liveUrl) fields.liveUrl = { stringValue: data.liveUrl };

  const res = await fetchWithAutoRefresh(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fields }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Falha ao criar projeto ${projectId}: ${errText}`);
  }

  return await res.json();
}
