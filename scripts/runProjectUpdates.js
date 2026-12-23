// scripts/runProjectUpdates.js
import { patchProjectDoc } from './updateProjectsFromAudit.js';

async function main() {
  console.log('=== ATUALIZANDO PROJETOS NO FIRESTORE (DEZ/2026) ===\n');

  // 1. Nexus ITAM (K3NaLEPgdfve7ND5hcfK)
  console.log('1. Atualizando Nexus ITAM (K3NaLEPgdfve7ND5hcfK)...');
  await patchProjectDoc('K3NaLEPgdfve7ND5hcfK', {
    version: '3.11.0',
    status: 'Em Andamento',
    priority: 'Alta',
    category: 'Sistemas & ERP',
    progress: 97,
    deadline: '2027-01-31',
    liveUrl: 'https://itam-nexus.web.app',
    leader: 'Délcio Farias Dias Neto',
    description:
      'Plataforma B2B Enterprise de Gestão de Ativos de TI (ITAM), Licenças (SAM), Termos CLT com Assinatura Digital, Service Desk Hub, Cloud Vault & VPS (ZIP streaming, HTTPS/TLS pinning, Sheets Live e Sync Fase 0), Frota RMM otimizada para larga escala e Módulo de Projetos & Entregas com 6 Microsserviços e WebSocket RFC 6455.',
    newChangelogEntry:
      'v3.11.0: [Deploy] Dashboard resiliente ao cache (Equipe Ativa + Projetos Cadastrados), upgrade completo do módulo de Projetos (entregas vinculadas, edição rápida, Kanban em 4 colunas, filtros avançados e CSV), Cloud Vault ZIP streaming + Sync Fase 0 e redução de ~90% no consumo de cota do Firestore no console, regras e gateway. (23/12/2026)',
  });
  console.log('-> Nexus ITAM atualizado.');

  // 2. Agente ITAM V3 (gc98F4re7ypE0uDobBUw)
  console.log('2. Atualizando Agente ITAM V3 (gc98F4re7ypE0uDobBUw)...');
  await patchProjectDoc('gc98F4re7ypE0uDobBUw', {
    version: '3.11.0',
    status: 'Em Andamento',
    priority: 'Alta',
    category: 'Infraestrutura & TI',
    progress: 96,
    deadline: '2027-01-31',
    leader: 'Délcio Farias Dias Neto',
    description:
      'Agente Windows RMM & NexusDesk (serviço SYSTEM, heartbeat adaptativo com economia em bateria/tela bloqueada, acesso remoto por quadros diferenciais, Wake-on-LAN, políticas de controle de acesso, inventário nativo WMI/Registry, Vault Auto-Sync com recuperação pós-reinício) + cliente Windows NexusVaultSync (CFAPI sob demanda estilo OneDrive).',
    newChangelogEntry:
      'v3.11.0: [Deploy] Heartbeat adaptativo (padrão 3 min, 1,5x na bateria, 2,5x com tela bloqueada, 20 s sob demanda e jitter ±10%), eliminação de polling duplicado entre serviço e bandeja (policy.json local + fallback 15/30 min), recuo inteligente em HTTP 429, Vault Auto-Sync resiliente e NexusVaultSync Fase 1 (18/18 E2E). (23/12/2026)',
  });
  console.log('-> Agente ITAM V3 atualizado.');

  // 3. SGM By Sabel (C0wIt78PnR8biAbAFIC6) — normaliza progresso 100% (Concluído) + categoria
  console.log('3. Normalizando SGM By Sabel (C0wIt78PnR8biAbAFIC6)...');
  await patchProjectDoc('C0wIt78PnR8biAbAFIC6', {
    status: 'Concluído',
    progress: 100,
    category: 'Sistemas & ERP',
  });
  console.log('-> SGM By Sabel normalizado.');

  // 4. By Sabel Logística (gWpag6BO1j9dzGVHMNSQ) — normaliza progresso 100% (Concluído) + categoria
  console.log('4. Normalizando By Sabel Logística (gWpag6BO1j9dzGVHMNSQ)...');
  await patchProjectDoc('gWpag6BO1j9dzGVHMNSQ', {
    status: 'Concluído',
    progress: 100,
    category: 'Sistemas & ERP',
  });
  console.log('-> By Sabel Logística normalizado.');

  // 5. Categorias e progresso numérico nos demais projetos do portfólio
  const categoryUpdates = [
    ['CzTHF6vZItW5ipWO7Ann', { category: 'BI & Dados', progress: 88 }],
    ['ecommerce-shineray-parts', { category: 'E-commerce', progress: 72 }],
    ['alinhaja-flutter-corp', { category: 'Mobile & Apps', progress: 85 }],
    ['eventgest-business-os', { category: 'Sistemas & ERP', progress: 80 }],
    ['V2cEZBzftoQafRPLuZXd', { category: 'Treinamento & LMS', progress: 50 }],
  ];
  for (const [docId, payload] of categoryUpdates) {
    console.log(`-> Categorizando ${docId}...`);
    await patchProjectDoc(docId, payload);
  }

  console.log('\n=== TODOS OS PROJETOS ATUALIZADOS COM SUCESSO NO FIRESTORE! ===');
}

main().catch((err) => {
  console.error('Erro na execução:', err);
  process.exit(1);
});
