// services/tests/e2e_cloud_vault/f37_acl_batch_resolver.test.js
// =============================================================================
// F-37: Resolvedor de ACL em lote dá exatamente o mesmo resultado do original
// =============================================================================

import { describe, expect, it } from 'vitest';
import {
  createAccessResolver,
  resolveEffectiveNodeAccess,
} from '../../service-storage/src/services/aclService.js';

// Gerador pseudoaleatório determinístico (falhas reproduzíveis)
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LEVELS = ['none', 'viewer_online', 'reader', 'editor', 'full_control'];
const USERS = [
  { email: 'fin@x.com', role: 'collaborator', department: 'Financeiro' },
  { email: 'rh@x.com', role: 'collaborator', department: 'RH' },
  { email: 'mem.ti@x.com', role: 'member', department: 'Suporte TI' },
  { email: 'mem.log@x.com', role: 'member', department: 'Logística' },
  { email: 'op@x.com', role: 'operator', department: 'Tecnologia' },
  { email: 'viewer@x.com', role: 'viewer', department: 'Financeiro' },
  { email: 'gestor@x.com', role: 'manager', department: 'Diretoria' },
];

function buildRandomTree(rand) {
  const nodes = [];
  let seq = 0;
  const add = (parent, name) => {
    seq += 1;
    const vPath = parent ? `${parent.virtual_path}/${name}` : `/${name}`;
    const node = { id: `n${seq}`, name, parent_id: parent ? parent.id : null, virtual_path: vPath, node_type: 'folder' };
    nodes.push(node);
    return node;
  };
  const roots = ['Setores', 'Espaco-Pessoal', 'Cofre-TI-Infra', 'Corporativo-Publico', 'Chamados', 'Outra'].map((r) => add(null, r));
  for (const dept of ['Financeiro', 'RH', 'TI']) add(roots[0], dept);
  for (const email of USERS.map((u) => u.email)) add(roots[1], email);
  const frontier = [...nodes];
  for (let i = 0; i < 220; i += 1) {
    const parent = frontier[Math.floor(rand() * frontier.length)];
    const child = add(parent, `item${i}`);
    if (rand() < 0.6) frontier.push(child);
  }

  const aclsByNodeId = new Map();
  for (const node of nodes) {
    if (rand() < 0.25) {
      const rules = [];
      const count = 1 + Math.floor(rand() * 3);
      for (let r = 0; r < count; r += 1) {
        const pick = rand();
        const level = LEVELS[Math.floor(rand() * LEVELS.length)];
        if (pick < 0.4) {
          rules.push({ target_type: 'user', target_value: USERS[Math.floor(rand() * USERS.length)].email, access_level: level });
        } else if (pick < 0.75) {
          const roles = ['collaborator', 'member', 'operator', 'viewer', 'manager', '*'];
          rules.push({ target_type: 'role', target_value: roles[Math.floor(rand() * roles.length)], access_level: level });
        } else {
          const depts = ['Financeiro', 'RH', 'Suporte TI', 'Logística', '*'];
          rules.push({ target_type: 'department', target_value: depts[Math.floor(rand() * depts.length)], access_level: level });
        }
      }
      aclsByNodeId.set(node.id, rules);
    }
  }
  return { nodes, nodesMap: new Map(nodes.map((n) => [n.id, n])), aclsByNodeId };
}

describe('createAccessResolver', () => {
  it('equivale ao resolvedor original em 25 árvores aleatórias, para todos os papéis', async () => {
    let compared = 0;
    for (let seed = 1; seed <= 25; seed += 1) {
      const { nodes, nodesMap, aclsByNodeId } = buildRandomTree(mulberry32(seed));
      for (const user of USERS) {
        const resolve = createAccessResolver('t1', user, { nodesMap, aclsByNodeId });
        // Ordem embaralhada: o cache não pode depender da ordem de consulta
        const order = [...nodes].sort(() => (mulberry32(seed * 31)() < 0.5 ? -1 : 1));
        for (const node of order) {
          const expected = await resolveEffectiveNodeAccess('t1', user, node, { nodesMap, aclsByNodeId });
          const actual = await resolve(node);
          if (actual !== expected) {
            throw new Error(`seed=${seed} user=${user.email} node=${node.virtual_path}: esperado ${expected}, veio ${actual}`);
          }
          compared += 1;
        }
      }
    }
    expect(compared).toBeGreaterThan(25 * USERS.length * 200);
  });
});
