// src/utils/projects.js
// -----------------------------------------------------------------------------
// Utilitarios puros para normalizacao, metricas, ordenacao e prazos de projetos.
// -----------------------------------------------------------------------------
import { endOfLocalDay, formatDateBR } from './dates';

export const PROJECT_STATUSES = [
  'Planejamento',
  'Em Andamento',
  'Revisão',
  'Pausado',
  'Concluído',
];

export const PROJECT_PRIORITIES = ['Crítica', 'Alta', 'Média', 'Baixa'];

export const PROJECT_CATEGORIES = [
  'Sistemas & ERP',
  'Infraestrutura & TI',
  'Mobile & Apps',
  'E-commerce',
  'BI & Dados',
  'Treinamento & LMS',
  'Geral',
];

const PRIORITY_RANK = {
  Crítica: 0,
  Alta: 1,
  Média: 2,
  Baixa: 3,
};

/**
 * Normaliza progresso (suporta numero ou string legada como "92") para inteiro 0..100.
 */
export const normalizeProgress = (value, status = '') => {
  const num = Number(value);
  if (Number.isFinite(num)) {
    return Math.max(0, Math.min(100, Math.round(num)));
  }
  return status === 'Concluído' ? 100 : 0;
};

/**
 * Verifica se o projeto esta com prazo vencido e ainda nao concluido.
 */
export const isProjectDelayed = (project, now = new Date()) => {
  if (!project?.deadline || project.status === 'Concluído') return false;
  const end = endOfLocalDay(project.deadline);
  return Boolean(end) && end < now;
};

/**
 * Retorna texto amigavel e tom semantico para o prazo do projeto.
 */
export const describeProjectDeadline = (project, now = new Date()) => {
  if (!project?.deadline) {
    return { label: 'Sem prazo', shortLabel: 'S/ Prazo', tone: 'muted', delayed: false };
  }
  const formatted = formatDateBR(project.deadline);
  const end = endOfLocalDay(project.deadline);
  if (!end) {
    return { label: formatted, shortLabel: formatted, tone: 'neutral', delayed: false };
  }

  if (project.status === 'Concluído') {
    return { label: formatted, shortLabel: formatted, tone: 'done', delayed: false };
  }

  const diffMs = end.getTime() - now.getTime();
  const diffDays = Math.ceil(diffMs / (24 * 60 * 60 * 1000));

  if (diffMs < 0) {
    const overdueDays = Math.max(1, Math.floor(Math.abs(diffMs) / (24 * 60 * 60 * 1000)));
    return {
      label: `${formatted} (${overdueDays}d atraso)`,
      shortLabel: formatted,
      tone: 'delayed',
      delayed: true,
      overdueDays,
    };
  }
  if (diffDays <= 7) {
    return {
      label: diffDays === 0 ? `${formatted} (hoje)` : `${formatted} (${diffDays}d)`,
      shortLabel: formatted,
      tone: 'soon',
      delayed: false,
      daysRemaining: diffDays,
    };
  }
  return { label: formatted, shortLabel: formatted, tone: 'neutral', delayed: false };
};

/**
 * Calcula metricas de tarefas vinculadas a um projeto.
 */
export const computeProjectTaskStats = (tasks = []) => {
  const list = Array.isArray(tasks) ? tasks : [];
  const total = list.length;
  const completed = list.filter((t) => {
    const st = String(t.status || '').toLowerCase();
    return st === 'concluída' || st === 'concluida' || st === 'done' || st === 'completed';
  }).length;
  const inProgress = list.filter((t) => {
    const st = String(t.status || '').toLowerCase();
    return st === 'em andamento' || st === 'doing' || st === 'in_progress';
  }).length;
  const pending = Math.max(0, total - completed - inProgress);
  const completionPct = total > 0 ? Math.round((completed / total) * 100) : 0;
  return { total, completed, inProgress, pending, completionPct };
};

const toTimestampMs = (value) => {
  if (!value) return 0;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * Ordena projetos por criterio escolhido.
 */
export const sortProjects = (projects = [], sortBy = 'recent') => {
  const copy = [...projects];
  copy.sort((a, b) => {
    if (sortBy === 'name') {
      return (a.name || '').localeCompare(b.name || '', 'pt-BR', { sensitivity: 'base' });
    }
    if (sortBy === 'priority') {
      const pa = PRIORITY_RANK[a.priority] ?? 99;
      const pb = PRIORITY_RANK[b.priority] ?? 99;
      if (pa !== pb) return pa - pb;
      return normalizeProgress(b.progress, b.status) - normalizeProgress(a.progress, a.status);
    }
    if (sortBy === 'progress_desc') {
      return normalizeProgress(b.progress, b.status) - normalizeProgress(a.progress, a.status);
    }
    if (sortBy === 'progress_asc') {
      return normalizeProgress(a.progress, a.status) - normalizeProgress(b.progress, b.status);
    }
    if (sortBy === 'deadline') {
      const da = a.deadline ? endOfLocalDay(a.deadline)?.getTime() ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
      const db = b.deadline ? endOfLocalDay(b.deadline)?.getTime() ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
      if (da !== db) return da - db;
      return (a.name || '').localeCompare(b.name || '', 'pt-BR', { sensitivity: 'base' });
    }
    // 'recent' (updatedAt -> createdAt desc)
    const ta = Math.max(toTimestampMs(a.updatedAt), toTimestampMs(a.createdAt));
    const tb = Math.max(toTimestampMs(b.updatedAt), toTimestampMs(b.createdAt));
    if (tb !== ta) return tb - ta;
    return (a.name || '').localeCompare(b.name || '', 'pt-BR', { sensitivity: 'base' });
  });
  return copy;
};

/**
 * Sanitiza URL externa (http/https) para links de producao ou repositorio.
 */
export const safeExternalUrl = (raw) => {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // URL invalida
  }
  return '';
};

/**
 * Extrai tag estruturada de uma entrada do Diario de Bordo (ex.: "[Deploy] ...").
 */
export const extractLogTag = (content = '') => {
  const match = String(content || '').match(/^\[(Marco|Sprint|Ajuste|Deploy|Decisão)\]\s*/i);
  if (!match) return { tag: '', cleanContent: content };
  return {
    tag: match[1],
    cleanContent: content.slice(match[0].length).trim(),
  };
};
