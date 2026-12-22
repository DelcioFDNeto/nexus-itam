// src/pages/ProjectsPage.jsx
import React, { useState, useEffect, useCallback, useMemo, useId, useRef } from 'react';
import { getProjects, createProject, updateProject, deleteProject } from '../services/projectService';
import { getEmployees } from '../services/employeeService';
import { getTasks } from '../services/taskService';
import {
  FolderGit2, Plus, Calendar, Trash2, LayoutGrid, Kanban, ListFilter,
  RefreshCcw, X, Search, CheckCircle2, Clock, AlertCircle,
  TrendingUp, DollarSign, ChevronRight, Sparkles, Layers,
  Edit3, Download, ArrowUpDown, ExternalLink, ListChecks, Tag,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { can } from '../utils/permissions';
import { useConfirm } from '../components/ConfirmDialog';
import { toast } from 'sonner';
import { parseBRL, formatBRL } from '../utils/currency';
import { safeImageUrl } from '../utils/sanitize';
import { captureFocusTarget, restoreFocusSafely, trapFocusWithin } from '../utils/focusTrap';
import { isTopmostModal } from '../utils/modalStack';
import {
  PROJECT_CATEGORIES,
  PROJECT_PRIORITIES,
  PROJECT_STATUSES,
  computeProjectTaskStats,
  describeProjectDeadline,
  isProjectDelayed,
  normalizeProgress,
  safeExternalUrl,
  sortProjects,
} from '../utils/projects';

const modalFieldClass =
  'w-full px-3.5 py-2.5 min-h-[44px] border border-slate-200 dark:border-zinc-700 bg-white dark:bg-[#111113] text-slate-900 dark:text-[#fafafa] placeholder:text-slate-400 dark:placeholder:text-zinc-500 rounded-xl transition-colors hover:border-slate-300 dark:hover:border-zinc-600 active:border-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:border-brand disabled:opacity-60 disabled:cursor-not-allowed disabled:bg-slate-100 dark:disabled:bg-zinc-900 aria-[invalid=true]:border-rose-500 aria-[invalid=true]:focus-visible:ring-rose-500';

const initialForm = {
  name: '',
  description: '',
  category: 'Sistemas & ERP',
  status: 'Planejamento',
  priority: 'Média',
  leader: '',
  deadline: '',
  version: '1.0',
  progress: 0,
  budget: '',
  coverImage: '',
  liveUrl: '',
  repoUrl: '',
  team: [],
};

const csvCell = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;

// Badges de prioridade com semantica visual precisa
const getPriorityBadge = (priority) => {
  switch (priority) {
    case 'Crítica':
      return {
        label: 'Crítica',
        bg: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900/60',
        dot: 'bg-rose-500',
      };
    case 'Alta':
      return {
        label: 'Alta',
        bg: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900/60',
        dot: 'bg-amber-500',
      };
    case 'Baixa':
      return {
        label: 'Baixa',
        bg: 'bg-slate-50 text-slate-700 border-slate-200 dark:bg-zinc-900 dark:text-zinc-300 dark:border-zinc-700',
        dot: 'bg-slate-400',
      };
    case 'Média':
    default:
      return {
        label: 'Média',
        bg: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900/60',
        dot: 'bg-sky-500',
      };
  }
};

const getStatusBadge = (status) => {
  switch (status) {
    case 'Em Andamento':
    case 'Revisão':
      return 'bg-sky-100 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300 border-sky-200 dark:border-sky-800';
    case 'Concluído':
      return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
    case 'Pausado':
      return 'bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 border-amber-200 dark:border-amber-800';
    case 'Planejamento':
    default:
      return 'bg-slate-100 text-slate-700 dark:bg-zinc-800 dark:text-zinc-300 border-slate-200 dark:border-zinc-700';
  }
};

// Card de projeto na visualizacao Grade/Kanban
const ProjectCard = ({
  project,
  taskStats,
  onEdit,
  onDelete,
  onQuickStatusChange,
  canWrite,
  deletingId,
  updatingStatusId,
  showQuickStatus = false,
}) => {
  const projectInitials = (project.name || 'P').substring(0, 2).toUpperCase();
  const priorityInfo = getPriorityBadge(project.priority);
  const progressPct = normalizeProgress(project.progress, project.status);
  const deadlineInfo = describeProjectDeadline(project);
  const safeCover = safeImageUrl(project.coverImage);
  const liveUrl = safeExternalUrl(project.liveUrl);

  return (
    <article className="bg-white dark:bg-[#111113] rounded-2xl p-5 border border-slate-200/80 dark:border-zinc-800 shadow-sm hover:border-brand/40 hover:shadow-md transition-colors group flex flex-col h-full relative [content-visibility:auto] [contain-intrinsic-size:auto_140px]">
      <div className="flex justify-between items-start mb-3 gap-2">
        <div className="flex gap-3 min-w-0">
          {safeCover ? (
            <img
              src={safeCover}
              alt=""
              className="w-11 h-11 rounded-xl object-cover shadow-sm bg-slate-100 dark:bg-zinc-800 shrink-0"
            />
          ) : (
            <div className="w-11 h-11 rounded-xl bg-brand text-brand-fg flex items-center justify-center font-black text-sm uppercase shadow-sm shrink-0">
              {projectInitials}
            </div>
          )}
          <div className="min-w-0">
            <h3 className="font-bold text-slate-900 dark:text-[#fafafa] leading-tight truncate">
              <Link
                to={`/projects/${project.id}`}
                className="group-hover:text-brand-aa transition-colors after:absolute after:inset-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
              >
                {project.name}
              </Link>
            </h3>
            <div className="flex flex-wrap items-center gap-1.5 mt-1">
              <span className="text-xs text-slate-600 dark:text-zinc-300 font-mono font-bold bg-slate-100 dark:bg-zinc-800 px-1.5 py-0.5 rounded tabular-nums">
                v{project.version || '1.0'}
              </span>
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-bold border ${priorityInfo.bg}`}>
                <span className={`w-1.5 h-1.5 rounded-full ${priorityInfo.dot}`} aria-hidden="true" />
                {priorityInfo.label}
              </span>
              {project.category && (
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-800/80 text-[11px] font-semibold text-slate-600 dark:text-zinc-400">
                  <Tag size={10} aria-hidden="true" />
                  {project.category}
                </span>
              )}
            </div>
          </div>
        </div>

        <span className={`px-2.5 py-1 rounded-lg text-xs font-black uppercase tracking-wide border shrink-0 ${getStatusBadge(project.status)}`}>
          {project.status || 'Planejamento'}
        </span>
      </div>

      <p className="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed line-clamp-2 mb-3 flex-1">
        {project.description || 'Sem descrição cadastrada para esta iniciativa.'}
      </p>

      {/* Entregas vinculadas & Orçamento */}
      <div className="space-y-2 mb-3">
        {taskStats && taskStats.total > 0 && (
          <div className="px-3 py-1.5 rounded-xl bg-sky-50/60 dark:bg-sky-950/25 border border-sky-200/60 dark:border-sky-900/50 flex items-center justify-between text-xs">
            <span className="font-bold text-sky-800 dark:text-sky-300 flex items-center gap-1.5">
              <ListChecks size={13} aria-hidden="true" /> Entregas
            </span>
            <span className="font-mono font-bold text-sky-900 dark:text-sky-200 tabular-nums">
              {taskStats.completed}/{taskStats.total} ({taskStats.completionPct}%)
            </span>
          </div>
        )}

        {parseBRL(project.budget) > 0 && (
          <div className="px-3 py-1.5 rounded-xl bg-slate-50 dark:bg-zinc-900/60 border border-slate-100 dark:border-zinc-800 flex items-center justify-between text-xs">
            <span className="text-xs uppercase font-bold text-slate-500 dark:text-zinc-400 flex items-center gap-1">
              <DollarSign size={13} className="text-emerald-500" aria-hidden="true" /> Orçamento
            </span>
            <span className="font-mono font-bold text-slate-800 dark:text-zinc-200 tabular-nums">
              {formatBRL(project.budget)}
            </span>
          </div>
        )}
      </div>

      <div className="mt-auto space-y-3">
        {/* Barra de Progresso */}
        <div>
          <div className="flex justify-between text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400 mb-1">
            <span>Progresso da Entrega</span>
            <span className="text-slate-700 dark:text-zinc-200 tabular-nums">{progressPct}%</span>
          </div>
          <div className="w-full bg-slate-100 dark:bg-zinc-800 rounded-full h-2 overflow-hidden p-0.5">
            <div
              className={`h-full rounded-full transition-colors ${
                project.status === 'Concluído' || progressPct === 100
                  ? 'bg-emerald-500'
                  : deadlineInfo.delayed
                  ? 'bg-amber-500'
                  : 'bg-brand'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        {/* Troca rapida de status no Kanban */}
        {showQuickStatus && canWrite && onQuickStatusChange && (
          <div className="relative z-10">
            <label htmlFor={`kanban-status-${project.id}`} className="sr-only">
              Mover status de {project.name}
            </label>
            <select
              id={`kanban-status-${project.id}`}
              value={project.status || 'Planejamento'}
              disabled={updatingStatusId === project.id}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => onQuickStatusChange(project, e.target.value)}
              className="w-full min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-900 text-xs font-bold text-slate-700 dark:text-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50"
            >
              {PROJECT_STATUSES.map((st) => (
                <option key={st} value={st}>
                  Mover para: {st}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Rodape do Card */}
        <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 flex justify-between items-center gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex -space-x-2">
              {(project.team || []).length > 0 ? (
                project.team.slice(0, 3).map((memberName, i) => (
                  <div
                    key={i}
                    title={memberName}
                    className="w-7 h-7 rounded-full bg-brand/10 dark:bg-brand/20 border-2 border-white dark:border-[#111113] flex items-center justify-center text-xs font-black text-brand-aa uppercase shadow-sm"
                  >
                    {memberName.substring(0, 2)}
                  </div>
                ))
              ) : project.leader ? (
                <div
                  title={`Líder: ${project.leader}`}
                  className="w-7 h-7 rounded-full bg-brand/10 dark:bg-brand/20 border-2 border-white dark:border-[#111113] flex items-center justify-center text-xs font-black text-brand-aa uppercase shadow-sm"
                >
                  {project.leader.substring(0, 2)}
                </div>
              ) : (
                <div title="Sem Equipe" className="w-7 h-7 rounded-full bg-slate-100 dark:bg-zinc-800 border-2 border-white dark:border-[#111113] flex items-center justify-center text-xs font-bold text-slate-400">
                  --
                </div>
              )}
              {(project.team || []).length > 3 && (
                <div className="w-7 h-7 rounded-full bg-slate-200 dark:bg-zinc-800 border-2 border-white dark:border-[#111113] flex items-center justify-center text-xs font-bold text-slate-700 dark:text-zinc-300 tabular-nums">
                  +{project.team.length - 3}
                </div>
              )}
            </div>
            {project.leader && (
              <span className="text-xs text-slate-600 dark:text-zinc-400 font-medium truncate max-w-[90px]" title={project.leader}>
                {project.leader.split(' ')[0]}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 relative z-10 shrink-0">
            <span
              className={`text-xs font-bold flex items-center gap-1 tabular-nums ${
                deadlineInfo.delayed
                  ? 'text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 px-2 py-0.5 rounded'
                  : deadlineInfo.tone === 'soon'
                  ? 'text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 px-2 py-0.5 rounded'
                  : project.deadline
                  ? 'text-slate-600 dark:text-zinc-300'
                  : 'text-slate-400 dark:text-zinc-500'
              }`}
              title={deadlineInfo.label}
            >
              <Calendar size={12} aria-hidden="true" /> {deadlineInfo.shortLabel}
            </span>

            {liveUrl && (
              <a
                href={liveUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                title="Abrir sistema em produção"
                aria-label={`Abrir link externo de ${project.name}`}
                className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center text-slate-400 dark:text-zinc-500 hover:text-sky-600 dark:hover:text-sky-400 transition-colors rounded-xl hover:bg-sky-50 dark:hover:bg-sky-950/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            )}

            {canWrite && onEdit && (
              <button
                type="button"
                onClick={(e) => onEdit(project, e)}
                title="Edição rápida do projeto"
                aria-label={`Editar projeto ${project.name}`}
                className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center text-slate-400 dark:text-zinc-500 hover:text-brand-aa transition-colors rounded-xl hover:bg-brand/10 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <Edit3 size={14} aria-hidden="true" />
              </button>
            )}

            {canWrite && (
              <button
                type="button"
                disabled={Boolean(deletingId)}
                onClick={(e) => onDelete(project.id, e)}
                title="Excluir projeto"
                aria-label={`Excluir projeto ${project.name}`}
                className="min-h-[38px] min-w-[38px] inline-flex items-center justify-center text-slate-400 dark:text-zinc-500 hover:text-rose-600 dark:hover:text-rose-400 transition-colors rounded-xl hover:bg-rose-50 dark:hover:bg-rose-950/30 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Trash2 size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
};

const ProjectsPage = () => {
  const { currentUser } = useAuth();
  const confirm = useConfirm();
  const tenantId = currentUser?.tenantId;
  const canWrite = can(currentUser, 'projects:write');

  const [projects, setProjects] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [updatingStatusId, setUpdatingStatusId] = useState(null);
  const [viewMode, setViewMode] = useState('grid'); // 'grid' | 'kanban' | 'table'
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingProjectId, setEditingProjectId] = useState(null);
  const [formData, setFormData] = useState(initialForm);

  const modalTitleId = useId();
  const modalRef = useRef(null);
  const firstInputRef = useRef(null);
  const previousFocusRef = useRef(null);
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const isMountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Filtros e ordenacao
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState('Todos');
  const [priorityFilter, setPriorityFilter] = useState('Todas');
  const [leaderFilter, setLeaderFilter] = useState('');
  const [sortBy, setSortBy] = useState('recent');

  useEffect(() => {
    if (!isModalOpen) return undefined;
    const container = modalRef.current;
    previousFocusRef.current = captureFocusTarget(container);
    const frameId = requestAnimationFrame(() => firstInputRef.current?.focus());
    const handleKeyDown = (e) => {
      if (!isTopmostModal(container)) return;
      if (e.key === 'Escape') {
        if (savingRef.current) return;
        e.stopPropagation();
        setIsModalOpen(false);
        return;
      }
      if (e.key === 'Tab') {
        trapFocusWithin(e, container);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      cancelAnimationFrame(frameId);
      window.removeEventListener('keydown', handleKeyDown);
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      restoreFocusSafely(previous, null, container);
    };
  }, [isModalOpen]);

  const loadProjects = useCallback(async ({ isCancelled } = {}) => {
    const seq = ++loadSeqRef.current;
    const stale = () => !isMountedRef.current || seq !== loadSeqRef.current || Boolean(isCancelled?.());

    if (!tenantId) {
      if (!stale()) {
        setProjects([]);
        setEmployees([]);
        setTasks([]);
        setLoading(false);
      }
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [pRes, eRes, tRes] = await Promise.allSettled([
        getProjects(tenantId),
        getEmployees(tenantId),
        getTasks(tenantId),
      ]);
      if (stale()) return;
      if (pRes.status === 'fulfilled') {
        setProjects(pRes.value || []);
      } else {
        setProjects([]);
        setLoadError('Não foi possível carregar o portfólio de projetos.');
      }
      setEmployees(eRes.status === 'fulfilled' ? eRes.value || [] : []);
      setTasks(tRes.status === 'fulfilled' ? tRes.value || [] : []);
    } catch (error) {
      console.error('Erro ao carregar projetos:', error);
      if (stale()) return;
      setLoadError('Erro ao carregar projetos.');
      toast.error('Erro ao carregar projetos.');
    } finally {
      if (!stale()) {
        setLoading(false);
      }
    }
  }, [tenantId]);

  useEffect(() => {
    let cancelled = false;
    loadProjects({ isCancelled: () => cancelled });
    return () => {
      cancelled = true;
    };
  }, [loadProjects]);

  // Mapa de estatisticas de tarefas por projeto
  const taskStatsByProjectId = useMemo(() => {
    const grouped = new Map();
    tasks.forEach((t) => {
      if (!t.projectId) return;
      if (!grouped.has(t.projectId)) grouped.set(t.projectId, []);
      grouped.get(t.projectId).push(t);
    });
    const out = {};
    grouped.forEach((list, projId) => {
      out[projId] = computeProjectTaskStats(list);
    });
    return out;
  }, [tasks]);

  // Lideres unicos para filtro
  const uniqueLeaders = useMemo(() => {
    const set = new Set();
    projects.forEach((p) => {
      if (p.leader && String(p.leader).trim()) set.add(String(p.leader).trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'pt-BR', { sensitivity: 'base' }));
  }, [projects]);

  // Metricas executivas consolidadas
  const stats = useMemo(() => {
    const total = projects.length;
    const inProgress = projects.filter((p) => p.status === 'Em Andamento' || p.status === 'Revisão').length;
    const completed = projects.filter((p) => p.status === 'Concluído').length;
    const planning = projects.filter((p) => p.status === 'Planejamento' || p.status === 'Pausado').length;
    const paused = projects.filter((p) => p.status === 'Pausado').length;
    const review = projects.filter((p) => p.status === 'Revisão').length;
    const delayed = projects.filter((p) => isProjectDelayed(p)).length;
    const avgProg = total > 0
      ? Math.round(projects.reduce((acc, p) => acc + normalizeProgress(p.progress, p.status), 0) / total)
      : 0;
    const totalBudget = projects.reduce((acc, p) => acc + parseBRL(p.budget), 0);

    return { total, inProgress, completed, planning, paused, review, delayed, avgProg, totalBudget };
  }, [projects]);

  const statusTabCounts = useMemo(() => ({
    Todos: stats.total,
    'Em Andamento': projects.filter((p) => p.status === 'Em Andamento').length,
    Revisão: stats.review,
    Planejamento: projects.filter((p) => p.status === 'Planejamento').length,
    Pausado: stats.paused,
    Concluído: stats.completed,
    Atrasados: stats.delayed,
  }), [projects, stats]);

  // Filtragem e ordenacao reativa
  const filteredProjects = useMemo(() => {
    const q = searchTerm.toLowerCase().trim();
    const filtered = projects.filter((p) => {
      const matchSearch = !q ||
        (p.name || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q) ||
        (p.category || '').toLowerCase().includes(q) ||
        (p.leader || '').toLowerCase().includes(q) ||
        (p.version || '').toLowerCase().includes(q) ||
        (p.team || []).some((m) => String(m).toLowerCase().includes(q));

      const matchStatus =
        statusFilter === 'Todos'
          ? true
          : statusFilter === 'Atrasados'
          ? isProjectDelayed(p)
          : statusFilter === 'Em Execução'
          ? p.status === 'Em Andamento' || p.status === 'Revisão'
          : p.status === statusFilter;

      const matchPriority = priorityFilter === 'Todas' || p.priority === priorityFilter;
      const matchLeader = !leaderFilter || (p.leader || '').trim() === leaderFilter;

      return matchSearch && matchStatus && matchPriority && matchLeader;
    });

    return sortProjects(filtered, sortBy);
  }, [projects, searchTerm, statusFilter, priorityFilter, leaderFilter, sortBy]);

  const hasActiveFilters = Boolean(searchTerm || statusFilter !== 'Todos' || priorityFilter !== 'Todas' || leaderFilter);

  const openCreateModal = () => {
    setEditingProjectId(null);
    setFormData(initialForm);
    setIsModalOpen(true);
  };

  const openEditModal = (project, e) => {
    e?.stopPropagation?.();
    setEditingProjectId(project.id);
    setFormData({
      name: project.name || '',
      description: project.description || '',
      category: project.category || 'Sistemas & ERP',
      status: project.status || 'Planejamento',
      priority: project.priority || 'Média',
      leader: project.leader || '',
      deadline: project.deadline || '',
      version: project.version || '1.0',
      progress: normalizeProgress(project.progress, project.status),
      budget: project.budget ?? '',
      coverImage: project.coverImage || '',
      liveUrl: project.liveUrl || '',
      repoUrl: project.repoUrl || '',
      team: Array.isArray(project.team) ? project.team : [],
    });
    setIsModalOpen(true);
  };

  const handleSubmitModal = async (e) => {
    e.preventDefault();
    if (saving) return;
    if (!tenantId) {
      toast.error('Sem contexto de tenant.');
      return;
    }
    const rawCover = (formData.coverImage || '').trim();
    if (rawCover && !safeImageUrl(rawCover)) {
      toast.error('URL da imagem de capa inválida.');
      return;
    }
    const rawLive = (formData.liveUrl || '').trim();
    if (rawLive && !safeExternalUrl(rawLive)) {
      toast.error('URL de produção inválida (use http:// ou https://).');
      return;
    }
    const rawRepo = (formData.repoUrl || '').trim();
    if (rawRepo && !safeExternalUrl(rawRepo)) {
      toast.error('URL do repositório inválida (use http:// ou https://).');
      return;
    }

    setSaving(true);
    try {
      const nextStatus = formData.status || 'Planejamento';
      const nextProgress =
        nextStatus === 'Concluído' && normalizeProgress(formData.progress) < 100
          ? 100
          : normalizeProgress(formData.progress, nextStatus);

      const basePayload = {
        name: formData.name.trim(),
        description: (formData.description || '').trim(),
        category: formData.category || 'Geral',
        status: nextStatus,
        priority: formData.priority || 'Média',
        leader: (formData.leader || '').trim(),
        budget: formData.budget ? parseBRL(formData.budget) : '',
        deadline: formData.deadline || '',
        version: (formData.version || '').trim() || '1.0',
        progress: nextProgress,
        team: formData.team || [],
        coverImage: rawCover,
        liveUrl: rawLive,
        repoUrl: rawRepo,
      };

      if (editingProjectId) {
        await updateProject(editingProjectId, basePayload);
        if (!isMountedRef.current) return;
        setProjects((prev) =>
          prev.map((p) => (p.id === editingProjectId ? { ...p, ...basePayload } : p))
        );
        setIsModalOpen(false);
        setEditingProjectId(null);
        toast.success('Projeto atualizado com sucesso.');
      } else {
        await createProject({
          ...basePayload,
          tenantId,
          changelog: [`v${basePayload.version}: Projeto iniciado. (${new Date().toLocaleDateString('pt-BR')})`],
        });
        if (!isMountedRef.current) return;
        setFormData(initialForm);
        setIsModalOpen(false);
        toast.success('Projeto criado com sucesso.');
        await loadProjects();
      }
    } catch (err) {
      console.error(err);
      if (isMountedRef.current) {
        toast.error(editingProjectId ? 'Erro ao atualizar projeto.' : 'Erro ao criar projeto.');
      }
    } finally {
      if (isMountedRef.current) setSaving(false);
    }
  };

  const handleQuickStatusChange = async (project, nextStatus) => {
    if (!nextStatus || nextStatus === project.status || updatingStatusId) return;
    setUpdatingStatusId(project.id);
    const nextProgress =
      nextStatus === 'Concluído' ? 100 : normalizeProgress(project.progress, nextStatus);
    try {
      await updateProject(project.id, { status: nextStatus, progress: nextProgress });
      if (!isMountedRef.current) return;
      setProjects((prev) =>
        prev.map((p) => (p.id === project.id ? { ...p, status: nextStatus, progress: nextProgress } : p))
      );
      toast.success(`${project.name} movido para "${nextStatus}".`);
    } catch (err) {
      console.error(err);
      if (isMountedRef.current) toast.error('Erro ao atualizar status do projeto.');
    } finally {
      if (isMountedRef.current) setUpdatingStatusId(null);
    }
  };

  const handleDelete = async (id, e) => {
    e.stopPropagation();
    if (deletingId || saving) return;
    const confirmed = await confirm({
      title: 'Excluir Projeto',
      message: 'Tem certeza que deseja apagar este projeto e desvincular suas tarefas? Esta ação não pode ser desfeita.',
      danger: true,
      confirmLabel: 'Excluir Projeto',
    });
    if (!confirmed || !isMountedRef.current) return;

    setDeletingId(id);
    try {
      await deleteProject(id, tenantId);
      if (!isMountedRef.current) return;
      toast.success('Projeto excluído com sucesso.');
      await loadProjects();
    } catch (err) {
      console.error(err);
      if (isMountedRef.current) toast.error('Erro ao excluir projeto.');
    } finally {
      if (isMountedRef.current) setDeletingId(null);
    }
  };

  const handleExportCsv = () => {
    const header = [
      'Projeto', 'Versão', 'Categoria', 'Status', 'Prioridade', 'Progresso (%)',
      'Líder', 'Equipe', 'Prazo', 'Orçamento (R$)', 'Entregas Concluídas', 'Total Entregas',
    ];
    const lines = filteredProjects.map((p) => {
      const ts = taskStatsByProjectId[p.id];
      return [
        p.name,
        p.version ? `v${p.version}` : 'v1.0',
        p.category || '',
        p.status || 'Planejamento',
        p.priority || 'Média',
        normalizeProgress(p.progress, p.status),
        p.leader || '',
        (p.team || []).join(', '),
        p.deadline || '',
        parseBRL(p.budget),
        ts ? ts.completed : 0,
        ts ? ts.total : 0,
      ].map(csvCell).join(';');
    });
    const blob = new Blob([`\uFEFF${[header.map(csvCell).join(';'), ...lines].join('\r\n')}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `projetos-nexus-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const KANBAN_COLUMNS = [
    {
      id: 'Planejamento',
      label: 'Planejamento & Backlog',
      filter: (p) => p.status === 'Planejamento',
      headerBg: 'bg-slate-100 dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 border-slate-200 dark:border-zinc-800',
    },
    {
      id: 'Em Andamento',
      label: 'Em Execução & Revisão',
      filter: (p) => p.status === 'Em Andamento' || p.status === 'Revisão',
      headerBg: 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-900/60',
    },
    {
      id: 'Pausado',
      label: 'Pausados',
      filter: (p) => p.status === 'Pausado',
      headerBg: 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-900/60',
    },
    {
      id: 'Concluído',
      label: 'Entregues & Concluídos',
      filter: (p) => p.status === 'Concluído',
      headerBg: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/60',
    },
  ];

  const STATUS_TABS = ['Todos', 'Em Andamento', 'Revisão', 'Planejamento', 'Pausado', 'Concluído', 'Atrasados'];

  return (
    <div className="p-4 md:p-8 max-w-[1600px] mx-auto pb-24 space-y-6 min-h-screen animate-fade-in">
      {/* Faixa superior com o titulo e controles */}
      <div className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-5">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-brand/10 text-brand-aa text-xs font-black uppercase tracking-wider mb-2">
            <Sparkles size={14} aria-hidden="true" /> Portfólio de Iniciativas &amp; Entregas
          </div>
          <h1 className="text-3xl font-black text-slate-900 dark:text-[#fafafa] flex items-center gap-3 tracking-tight">
            <FolderGit2 className="text-brand-aa" size={32} aria-hidden="true" /> Central de Projetos
          </h1>
          <p className="text-slate-500 dark:text-zinc-400 mt-1 text-sm">
            Planejamento estratégico, acompanhamento de entregas, diário de bordo e sprints operacionais.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {/* Seletor de visualizacoes */}
          <div className="flex items-center bg-white dark:bg-[#111113] p-1 rounded-2xl border border-slate-200 dark:border-zinc-800 shadow-sm">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              aria-pressed={viewMode === 'grid'}
              title="Visualização em Grade"
              className={`px-3 min-h-[44px] rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                viewMode === 'grid'
                  ? 'bg-slate-900 text-white dark:bg-brand dark:text-brand-fg shadow-sm'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-[#fafafa]'
              }`}
            >
              <LayoutGrid size={18} aria-hidden="true" />
              <span className="hidden sm:inline">Grade</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('kanban')}
              aria-pressed={viewMode === 'kanban'}
              title="Visualização em Kanban"
              className={`px-3 min-h-[44px] rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                viewMode === 'kanban'
                  ? 'bg-slate-900 text-white dark:bg-brand dark:text-brand-fg shadow-sm'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-[#fafafa]'
              }`}
            >
              <Kanban size={18} aria-hidden="true" />
              <span className="hidden sm:inline">Quadro</span>
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-pressed={viewMode === 'table'}
              title="Visualização em Tabela"
              className={`px-3 min-h-[44px] rounded-xl font-bold text-xs flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
                viewMode === 'table'
                  ? 'bg-slate-900 text-white dark:bg-brand dark:text-brand-fg shadow-sm'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-[#fafafa]'
              }`}
            >
              <ListFilter size={18} aria-hidden="true" />
              <span className="hidden sm:inline">Tabela</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={!filteredProjects.length}
            className="min-h-[44px] px-3.5 rounded-2xl bg-white dark:bg-[#111113] border border-slate-200 dark:border-zinc-800 text-xs font-bold text-slate-700 dark:text-zinc-200 hover:bg-slate-50 dark:hover:bg-zinc-900 inline-flex items-center gap-1.5 shadow-sm disabled:opacity-40 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
          >
            <Download size={15} aria-hidden="true" />
            <span>CSV</span>
          </button>

          {canWrite && (
            <button
              type="button"
              onClick={openCreateModal}
              className="bg-brand hover:bg-brand-dark text-brand-fg px-5 min-h-[44px] rounded-2xl font-bold flex items-center gap-2 text-sm shadow-sm active:scale-[0.98] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <Plus size={18} aria-hidden="true" /> Novo Projeto
            </button>
          )}
        </div>
      </div>

      {/* KPI Cards Bar (interativos para filtrar em 1 clique) */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <button
          type="button"
          onClick={() => setStatusFilter('Todos')}
          aria-pressed={statusFilter === 'Todos'}
          className={`text-left bg-white dark:bg-[#111113] p-4 rounded-2xl border shadow-sm flex flex-col justify-between transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
            statusFilter === 'Todos'
              ? 'border-brand ring-1 ring-brand/30'
              : 'border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
          }`}
        >
          <span className="text-xs font-bold text-slate-500 dark:text-zinc-400 uppercase tracking-wider flex items-center gap-1.5">
            <Layers size={14} className="text-brand-aa" aria-hidden="true" /> Total Iniciativas
          </span>
          <p className="text-2xl font-black text-slate-900 dark:text-[#fafafa] mt-2 tabular-nums">{stats.total}</p>
          <span className="text-xs text-slate-500 dark:text-zinc-400 mt-1">Portfólio cadastrado</span>
        </button>

        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === 'Em Execução' ? 'Todos' : 'Em Execução')}
          aria-pressed={statusFilter === 'Em Execução'}
          className={`text-left bg-white dark:bg-[#111113] p-4 rounded-2xl border shadow-sm flex flex-col justify-between transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
            statusFilter === 'Em Execução'
              ? 'border-sky-500 ring-1 ring-sky-500/30'
              : 'border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
          }`}
        >
          <span className="text-xs font-bold text-sky-700 dark:text-sky-400 uppercase tracking-wider flex items-center gap-1.5">
            <Clock size={14} aria-hidden="true" /> Em Execução
          </span>
          <p className="text-2xl font-black text-sky-700 dark:text-sky-400 mt-2 tabular-nums">{stats.inProgress}</p>
          <span className="text-xs text-slate-500 dark:text-zinc-400 mt-1">Sprints ativas</span>
        </button>

        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === 'Concluído' ? 'Todos' : 'Concluído')}
          aria-pressed={statusFilter === 'Concluído'}
          className={`text-left bg-white dark:bg-[#111113] p-4 rounded-2xl border shadow-sm flex flex-col justify-between transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
            statusFilter === 'Concluído'
              ? 'border-emerald-500 ring-1 ring-emerald-500/30'
              : 'border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
          }`}
        >
          <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
            <CheckCircle2 size={14} aria-hidden="true" /> Concluídos
          </span>
          <p className="text-2xl font-black text-emerald-700 dark:text-emerald-400 mt-2 tabular-nums">{stats.completed}</p>
          <span className="text-xs text-slate-500 dark:text-zinc-400 mt-1">Entregas homologadas</span>
        </button>

        <button
          type="button"
          onClick={() => setStatusFilter(statusFilter === 'Atrasados' ? 'Todos' : 'Atrasados')}
          aria-pressed={statusFilter === 'Atrasados'}
          className={`text-left bg-white dark:bg-[#111113] p-4 rounded-2xl border shadow-sm flex flex-col justify-between transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand ${
            statusFilter === 'Atrasados'
              ? 'border-rose-500 ring-1 ring-rose-500/30'
              : 'border-slate-200/80 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700'
          }`}
        >
          <span className={`text-xs font-bold uppercase tracking-wider flex items-center gap-1.5 ${stats.delayed > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-zinc-400'}`}>
            <AlertCircle size={14} aria-hidden="true" /> Atrasados
          </span>
          <p className={`text-2xl font-black mt-2 tabular-nums ${stats.delayed > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-slate-800 dark:text-zinc-200'}`}>
            {stats.delayed}
          </p>
          <span className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
            {stats.planning > 0 ? `${stats.planning} planej./paus.` : 'Prazos em dia'}
          </span>
        </button>

        <div className="bg-white dark:bg-[#111113] p-4 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm flex flex-col justify-between">
          <span className="text-xs font-bold text-sky-700 dark:text-sky-400 uppercase tracking-wider flex items-center gap-1.5">
            <TrendingUp size={14} aria-hidden="true" /> Progresso Médio
          </span>
          <p className="text-2xl font-black text-sky-700 dark:text-sky-400 mt-2 tabular-nums">{stats.avgProg}%</p>
          <div className="w-full bg-slate-100 dark:bg-zinc-800 h-1.5 rounded-full mt-1.5 overflow-hidden">
            <div className="h-full bg-brand rounded-full" style={{ width: `${stats.avgProg}%` }} />
          </div>
        </div>

        <div className="bg-white dark:bg-[#111113] p-4 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm flex flex-col justify-between">
          <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-1.5">
            <DollarSign size={14} aria-hidden="true" /> Orçamento Total
          </span>
          <p className="text-lg font-black text-slate-900 dark:text-[#fafafa] mt-2 truncate tabular-nums" title={formatBRL(stats.totalBudget)}>
            {formatBRL(stats.totalBudget)}
          </p>
          <span className="text-xs text-slate-500 dark:text-zinc-400 mt-1">Investimento previsto</span>
        </div>
      </div>

      {/* Barra de Filtros, Ordenacao e Busca em Tempo Real */}
      <div className="bg-white dark:bg-[#111113] p-4 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm space-y-3">
        <div className="flex flex-col lg:flex-row items-stretch lg:items-center gap-3">
          {/* Campo de Busca */}
          <div className="relative flex-1">
            <label htmlFor="projects-search" className="sr-only">Buscar projetos</label>
            <Search size={17} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              id="projects-search"
              name="projects-search"
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Buscar por nome do projeto, líder, categoria, versão, membro da equipe…"
              className="w-full pl-10 pr-11 h-[44px] rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50/50 dark:bg-[#111113] text-slate-900 dark:text-[#fafafa] placeholder:text-slate-400 dark:placeholder:text-zinc-500 text-sm transition-colors hover:border-slate-300 dark:hover:border-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                aria-label="Limpar busca"
                className="absolute right-1 top-1/2 -translate-y-1/2 min-h-[40px] min-w-[40px] inline-flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-[#fafafa] rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 shrink-0">
            <label htmlFor="projects-priority-filter" className="sr-only">Filtrar por prioridade</label>
            <select
              id="projects-priority-filter"
              name="projects-priority-filter"
              value={priorityFilter}
              onChange={(e) => setPriorityFilter(e.target.value)}
              className="px-3 h-[44px] rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-[#18181b] text-slate-700 dark:text-zinc-200 text-xs font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <option value="Todas">Prioridade: Todas</option>
              {PROJECT_PRIORITIES.map((pr) => (
                <option key={pr} value={pr}>{pr}</option>
              ))}
            </select>

            <label htmlFor="projects-leader-filter" className="sr-only">Filtrar por líder</label>
            <select
              id="projects-leader-filter"
              name="projects-leader-filter"
              value={leaderFilter}
              onChange={(e) => setLeaderFilter(e.target.value)}
              className="px-3 h-[44px] rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-[#18181b] text-slate-700 dark:text-zinc-200 text-xs font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            >
              <option value="">Todos os líderes</option>
              {uniqueLeaders.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>

            <div className="relative">
              <label htmlFor="projects-sort-by" className="sr-only">Ordenar projetos</label>
              <ArrowUpDown size={13} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden="true" />
              <select
                id="projects-sort-by"
                name="projects-sort-by"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                className="w-full pl-8 pr-3 h-[44px] rounded-xl border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-[#18181b] text-slate-700 dark:text-zinc-200 text-xs font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
              >
                <option value="recent">Mais recentes</option>
                <option value="priority">Maior prioridade</option>
                <option value="progress_desc">Maior progresso</option>
                <option value="progress_asc">Menor progresso</option>
                <option value="deadline">Prazo mais próximo</option>
                <option value="name">Nome (A–Z)</option>
              </select>
            </div>
          </div>
        </div>

        {/* Abas completas de Status (incluindo Revisao, Pausado e Atrasados) */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar" role="group" aria-label="Filtrar projetos por status">
            {STATUS_TABS.map((st) => {
              const count = statusTabCounts[st] ?? 0;
              const active = statusFilter === st;
              return (
                <button
                  key={st}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(st)}
                  className={`px-3 min-h-[40px] rounded-xl text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand tabular-nums ${
                    active
                      ? 'bg-slate-900 text-white dark:bg-[#fafafa] dark:text-[#09090b] shadow-sm'
                      : 'text-slate-600 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-900'
                  }`}
                >
                  <span>{st}</span>
                  <span className={`font-mono text-[11px] ${active ? 'opacity-80' : 'text-slate-400 dark:text-zinc-500'}`}>
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400 tabular-nums">
            <span>
              Exibindo <strong className="text-slate-900 dark:text-[#fafafa]">{filteredProjects.length}</strong> de {projects.length}
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setStatusFilter('Todos');
                  setPriorityFilter('Todas');
                  setLeaderFilter('');
                }}
                className="px-2.5 py-1.5 rounded-lg text-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500"
              >
                Limpar Filtros
              </button>
            )}
          </div>
        </div>
      </div>

      {loadError ? (
        <div role="alert" className="rounded-2xl border border-rose-200 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/30 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <AlertCircle size={22} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <h2 className="text-base font-bold text-rose-900 dark:text-rose-200">Erro ao carregar projetos</h2>
              <p className="text-xs text-rose-700 dark:text-rose-300 mt-1">{loadError}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadProjects}
            className="inline-flex items-center justify-center gap-2 px-4 min-h-[44px] rounded-xl bg-white dark:bg-[#111113] border border-rose-200 dark:border-rose-800 text-xs font-bold text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-950/60 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 shrink-0"
          >
            <RefreshCcw size={15} aria-hidden="true" /> Tentar novamente
          </button>
        </div>
      ) : loading ? (
        <div role="status" className="flex flex-col items-center justify-center h-64 text-slate-500 dark:text-zinc-400">
          <RefreshCcw size={32} className="animate-spin text-brand-aa mb-3" aria-hidden="true" />
          <p className="text-sm font-bold">Carregando portfólio de projetos…</p>
        </div>
      ) : (
        <>
          {/* VISUALIZACAO EM GRADE */}
          {viewMode === 'grid' && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-5">
              {filteredProjects.map((project) => (
                <ProjectCard
                  key={project.id}
                  project={project}
                  taskStats={taskStatsByProjectId[project.id]}
                  onEdit={openEditModal}
                  onDelete={handleDelete}
                  canWrite={canWrite}
                  deletingId={deletingId}
                />
              ))}
              {filteredProjects.length === 0 && (
                <div className="col-span-full text-center py-20 text-slate-500 dark:text-zinc-400 border-2 border-dashed border-slate-200 dark:border-zinc-800 rounded-2xl bg-white/50 dark:bg-[#111113]/50">
                  <FolderGit2 size={48} className="mx-auto mb-3 opacity-30 text-brand-aa" aria-hidden="true" />
                  <p className="font-bold text-slate-700 dark:text-zinc-200">Nenhum projeto encontrado</p>
                  <p className="text-xs mt-1 text-slate-500 dark:text-zinc-400">
                    {hasActiveFilters
                      ? 'Tente ajustar os filtros ou a busca acima.'
                      : canWrite
                      ? 'Clique em "Novo Projeto" para iniciar sua primeira iniciativa.'
                      : 'Nenhum projeto cadastrado.'}
                  </p>
                </div>
              )}
            </div>
          )}

          {/* VISUALIZACAO EM KANBAN COM MOVIMENTACAO RAPIDA */}
          {viewMode === 'kanban' && (
            <div className="flex gap-6 overflow-x-auto pb-6 items-start min-h-[600px]">
              {KANBAN_COLUMNS.map((col) => {
                const colProjects = filteredProjects.filter(col.filter);
                const colBudget = colProjects.reduce((acc, p) => acc + parseBRL(p.budget), 0);

                return (
                  <div
                    key={col.id}
                    className="min-w-[340px] w-[380px] shrink-0 flex flex-col bg-slate-50 dark:bg-zinc-900/60 rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm"
                  >
                    <div className={`p-4 border-b rounded-t-2xl flex justify-between items-center sticky top-0 backdrop-blur-sm z-10 ${col.headerBg}`}>
                      <div>
                        <h3 className="font-black text-sm tracking-tight">{col.label}</h3>
                        <p className="text-xs opacity-80 font-mono tabular-nums">{formatBRL(colBudget)} alocados</p>
                      </div>
                      <span className="bg-white/90 dark:bg-[#111113] px-2.5 py-0.5 rounded-full text-xs font-black shadow-sm tabular-nums">
                        {colProjects.length}
                      </span>
                    </div>

                    <div className="p-3 space-y-3 overflow-y-auto max-h-[72vh] custom-scrollbar">
                      {colProjects.map((project) => (
                        <div key={project.id}>
                          <ProjectCard
                            project={project}
                            taskStats={taskStatsByProjectId[project.id]}
                            onEdit={openEditModal}
                            onDelete={handleDelete}
                            onQuickStatusChange={handleQuickStatusChange}
                            updatingStatusId={updatingStatusId}
                            showQuickStatus
                            canWrite={canWrite}
                            deletingId={deletingId}
                          />
                        </div>
                      ))}
                      {colProjects.length === 0 && (
                        <div className="h-32 flex flex-col items-center justify-center border-2 border-dashed border-slate-200 dark:border-zinc-800 rounded-xl text-slate-500 dark:text-zinc-400">
                          <p className="text-xs font-bold uppercase tracking-wider">Coluna Vazia</p>
                          <p className="text-xs mt-0.5">Nenhum projeto neste estágio</p>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* VISUALIZACAO EM TABELA EXECUTIVA */}
          {viewMode === 'table' && (
            <div className="bg-white dark:bg-[#111113] rounded-2xl border border-slate-200/80 dark:border-zinc-800 shadow-sm overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-zinc-900/80 border-b border-slate-200 dark:border-zinc-800 text-xs font-black uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                      <th className="p-4">Iniciativa &amp; Versão</th>
                      <th className="p-4">Status</th>
                      <th className="p-4">Prioridade</th>
                      <th className="p-4">Líder &amp; Equipe</th>
                      <th className="p-4">Prazo</th>
                      <th className="p-4">Progresso &amp; Entregas</th>
                      <th className="p-4 text-right">Orçamento</th>
                      <th className="p-4 text-center">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 text-xs">
                    {filteredProjects.map((project) => {
                      const priorityInfo = getPriorityBadge(project.priority);
                      const deadlineInfo = describeProjectDeadline(project);
                      const progressPct = normalizeProgress(project.progress, project.status);
                      const ts = taskStatsByProjectId[project.id];
                      const safeCover = safeImageUrl(project.coverImage);

                      return (
                        <tr
                          key={project.id}
                          className="hover:bg-slate-50/80 dark:hover:bg-zinc-900/60 transition-colors group"
                        >
                          <td className="p-4">
                            <div className="flex items-center gap-3">
                              {safeCover ? (
                                <img src={safeCover} alt="" className="w-8 h-8 rounded-lg object-cover shrink-0" />
                              ) : (
                                <div className="w-8 h-8 rounded-lg bg-brand/10 text-brand-aa font-black text-xs flex items-center justify-center shrink-0">
                                  {(project.name || 'P').substring(0, 2).toUpperCase()}
                                </div>
                              )}
                              <div className="min-w-0">
                                <Link
                                  to={`/projects/${project.id}`}
                                  className="font-bold text-slate-900 dark:text-[#fafafa] hover:text-brand-aa transition-colors truncate block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand rounded"
                                >
                                  {project.name}
                                </Link>
                                <div className="flex items-center gap-2 text-slate-500 dark:text-zinc-400 mt-0.5">
                                  <span className="font-mono tabular-nums">v{project.version || '1.0'}</span>
                                  {project.category && <span>· {project.category}</span>}
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="p-4">
                            <span className={`px-2.5 py-1 rounded-lg text-xs font-black uppercase tracking-wide border whitespace-nowrap ${getStatusBadge(project.status)}`}>
                              {project.status || 'Planejamento'}
                            </span>
                          </td>

                          <td className="p-4">
                            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-bold border ${priorityInfo.bg}`}>
                              <span className={`w-1.5 h-1.5 rounded-full ${priorityInfo.dot}`} aria-hidden="true" />
                              {priorityInfo.label}
                            </span>
                          </td>

                          <td className="p-4">
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-slate-700 dark:text-zinc-200">
                                {project.leader || 'Não atribuído'}
                              </span>
                              {(project.team || []).length > 0 && (
                                <span className="bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 px-1.5 py-0.5 rounded text-xs font-mono tabular-nums">
                                  +{project.team.length}
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="p-4">
                            <span
                              className={`font-mono font-bold flex items-center gap-1 tabular-nums whitespace-nowrap ${
                                deadlineInfo.delayed ? 'text-rose-600 dark:text-rose-400' : 'text-slate-600 dark:text-zinc-300'
                              }`}
                              title={deadlineInfo.label}
                            >
                              <Calendar size={13} className="text-slate-400 shrink-0" aria-hidden="true" />
                              {deadlineInfo.shortLabel}
                            </span>
                          </td>

                          <td className="p-4">
                            <div className="w-36 space-y-1">
                              <div className="flex justify-between text-xs font-bold tabular-nums">
                                <span className="text-slate-600 dark:text-zinc-300">{progressPct}%</span>
                                {ts && ts.total > 0 && (
                                  <span className="text-sky-600 dark:text-sky-400 font-mono">
                                    {ts.completed}/{ts.total}
                                  </span>
                                )}
                              </div>
                              <div className="w-full bg-slate-100 dark:bg-zinc-800 h-1.5 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    project.status === 'Concluído' || progressPct === 100
                                      ? 'bg-emerald-500'
                                      : deadlineInfo.delayed
                                      ? 'bg-amber-500'
                                      : 'bg-brand'
                                  }`}
                                  style={{ width: `${progressPct}%` }}
                                />
                              </div>
                            </div>
                          </td>

                          <td className="p-4 text-right font-mono font-bold text-slate-800 dark:text-zinc-200 tabular-nums whitespace-nowrap">
                            {formatBRL(project.budget)}
                          </td>

                          <td className="p-4 text-center">
                            <div className="flex items-center justify-center gap-1">
                              <Link
                                to={`/projects/${project.id}`}
                                aria-label={`Abrir detalhes de ${project.name}`}
                                className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl text-slate-500 hover:text-brand-aa hover:bg-brand/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                                title="Abrir Detalhes"
                              >
                                <ChevronRight size={18} aria-hidden="true" />
                              </Link>
                              {canWrite && (
                                <button
                                  type="button"
                                  onClick={(e) => openEditModal(project, e)}
                                  aria-label={`Editar projeto ${project.name}`}
                                  className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl text-slate-500 hover:text-brand-aa hover:bg-brand/10 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                                  title="Edição Rápida"
                                >
                                  <Edit3 size={15} aria-hidden="true" />
                                </button>
                              )}
                              {canWrite && (
                                <button
                                  type="button"
                                  disabled={Boolean(deletingId)}
                                  onClick={(e) => handleDelete(project.id, e)}
                                  aria-label={`Excluir projeto ${project.name}`}
                                  className="min-h-[40px] min-w-[40px] inline-flex items-center justify-center rounded-xl text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 disabled:opacity-50 disabled:cursor-not-allowed"
                                  title="Excluir Projeto"
                                >
                                  <Trash2 size={15} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {filteredProjects.length === 0 && (
                      <tr>
                        <td colSpan="8" className="p-12 text-center text-slate-500 dark:text-zinc-400">
                          Nenhum projeto encontrado com os filtros selecionados.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* Modal de Criacao / Edicao Rapida de Projeto */}
      {isModalOpen && (
        <div
          className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setIsModalOpen(false);
          }}
        >
          <div
            ref={modalRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby={modalTitleId}
            className="bg-white dark:bg-[#111113] rounded-3xl shadow-2xl w-full max-w-xl p-6 md:p-8 animate-zoom-in border border-slate-200 dark:border-zinc-800 max-h-[92vh] overflow-y-auto overscroll-contain"
          >
            <div className="flex justify-between items-center mb-6 pb-4 border-b border-slate-100 dark:border-zinc-800">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-brand/10 text-brand-aa">
                  {editingProjectId ? <Edit3 size={22} aria-hidden="true" /> : <FolderGit2 size={24} aria-hidden="true" />}
                </div>
                <div>
                  <h2 id={modalTitleId} className="text-xl font-black text-slate-900 dark:text-[#fafafa]">
                    {editingProjectId ? 'Editar Projeto' : 'Iniciar Novo Projeto'}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    {editingProjectId
                      ? 'Atualize versão, status, progresso, equipe e links rapidamente.'
                      : 'Defina metas, equipe, orçamento e entregáveis macro.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setIsModalOpen(false)}
                aria-label="Fechar janela de projeto"
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-[#fafafa] hover:bg-slate-100 dark:hover:bg-zinc-800 rounded-xl transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <X size={20} aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleSubmitModal} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="sm:col-span-2">
                  <label htmlFor="proj-name" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Nome da Iniciativa *</label>
                  <input
                    ref={firstInputRef}
                    id="proj-name"
                    name="proj-name"
                    required
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className={`${modalFieldClass} font-bold text-sm`}
                    placeholder="Ex: Modernização do Parque de Notebooks Filial Belém"
                  />
                </div>
                <div>
                  <label htmlFor="proj-category" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Categoria</label>
                  <select
                    id="proj-category"
                    name="proj-category"
                    value={formData.category}
                    onChange={(e) => setFormData({ ...formData, category: e.target.value })}
                    className={`${modalFieldClass} text-xs font-semibold cursor-pointer`}
                  >
                    {PROJECT_CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="proj-desc" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Objetivo &amp; Escopo</label>
                <textarea
                  id="proj-desc"
                  name="proj-desc"
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  className={`${modalFieldClass} text-sm leading-relaxed`}
                  rows="3"
                  placeholder="Descreva o propósito da entrega, impactos para o negócio e premissas…"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label htmlFor="proj-version" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Versão</label>
                  <input
                    id="proj-version"
                    name="proj-version"
                    value={formData.version}
                    onChange={(e) => setFormData({ ...formData, version: e.target.value })}
                    className={`${modalFieldClass} font-mono text-sm tabular-nums`}
                    placeholder="1.0"
                  />
                </div>

                <div>
                  <label htmlFor="proj-priority" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Prioridade</label>
                  <select
                    id="proj-priority"
                    name="proj-priority"
                    value={formData.priority}
                    onChange={(e) => setFormData({ ...formData, priority: e.target.value })}
                    className={`${modalFieldClass} text-sm cursor-pointer`}
                  >
                    {PROJECT_PRIORITIES.map((pr) => (
                      <option key={pr} value={pr}>{pr}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="proj-status" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Status</label>
                  <select
                    id="proj-status"
                    name="proj-status"
                    value={formData.status}
                    onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                    className={`${modalFieldClass} text-sm cursor-pointer`}
                  >
                    {PROJECT_STATUSES.map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Progresso interativo */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="proj-progress" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase">
                    Progresso da Entrega
                  </label>
                  <span className="font-mono text-xs font-black text-brand-aa tabular-nums">
                    {normalizeProgress(formData.progress)}%
                  </span>
                </div>
                <input
                  id="proj-progress"
                  name="proj-progress"
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={normalizeProgress(formData.progress)}
                  onChange={(e) => setFormData({ ...formData, progress: Number(e.target.value) })}
                  className="w-full accent-brand cursor-pointer"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="proj-budget" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Orçamento Estimado (R$)</label>
                  <input
                    id="proj-budget"
                    name="proj-budget"
                    type="text"
                    value={formData.budget}
                    onChange={(e) => setFormData({ ...formData, budget: e.target.value })}
                    placeholder="Ex: 50.000,00 ou 50000"
                    className={`${modalFieldClass} text-sm font-mono tabular-nums`}
                  />
                </div>

                <div>
                  <label htmlFor="proj-deadline" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Prazo de Entrega</label>
                  <input
                    id="proj-deadline"
                    name="proj-deadline"
                    type="date"
                    value={formData.deadline}
                    onChange={(e) => setFormData({ ...formData, deadline: e.target.value })}
                    className={`${modalFieldClass} text-sm tabular-nums`}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="proj-leader" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Líder do Projeto</label>
                <select
                  id="proj-leader"
                  name="proj-leader"
                  value={formData.leader}
                  onChange={(e) => setFormData({ ...formData, leader: e.target.value })}
                  className={`${modalFieldClass} cursor-pointer text-sm`}
                >
                  <option value="">Selecione o líder responsável…</option>
                  {formData.leader && !employees.some((emp) => emp.name === formData.leader) && (
                    <option value={formData.leader}>{formData.leader}</option>
                  )}
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.name}>
                      {emp.name} ({emp.role || 'Colaborador'})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <span id="proj-team-label" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Equipe Técnica Alocada</span>
                <div role="group" aria-labelledby="proj-team-label" className="max-h-36 overflow-y-auto border border-slate-200 dark:border-zinc-700 bg-white dark:bg-[#111113] rounded-xl p-2 space-y-1 custom-scrollbar">
                  {employees.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-zinc-400 p-2">Nenhum colaborador cadastrado para alocação.</p>
                  ) : (
                    employees.map((emp) => {
                      const isSelected = (formData.team || []).includes(emp.name);
                      const checkboxId = `proj-team-${emp.id}`;
                      return (
                        <label htmlFor={checkboxId} key={emp.id} className="flex items-center gap-2.5 text-xs px-2 min-h-[40px] rounded-lg hover:bg-slate-50 dark:hover:bg-zinc-800 cursor-pointer text-slate-800 dark:text-zinc-200">
                          <input
                            id={checkboxId}
                            name={`proj-team-${emp.id}`}
                            type="checkbox"
                            checked={isSelected}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setFormData((prev) => ({ ...prev, team: [...(prev.team || []), emp.name] }));
                              } else {
                                setFormData((prev) => ({ ...prev, team: (prev.team || []).filter((n) => n !== emp.name) }));
                              }
                            }}
                            className="h-4 w-4 rounded accent-brand transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-60 disabled:cursor-not-allowed"
                          />
                          <span className="font-medium">{emp.name}</span>
                          {emp.role && <span className="text-slate-500 dark:text-zinc-400 text-xs">({emp.role})</span>}
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="proj-live-url" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">URL em Produção (Opcional)</label>
                  <input
                    id="proj-live-url"
                    name="proj-live-url"
                    type="url"
                    value={formData.liveUrl}
                    onChange={(e) => setFormData({ ...formData, liveUrl: e.target.value })}
                    placeholder="https://sistema.empresa.com.br"
                    className={`${modalFieldClass} text-xs font-mono`}
                  />
                </div>
                <div>
                  <label htmlFor="proj-repo-url" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">Repositório / Docs (Opcional)</label>
                  <input
                    id="proj-repo-url"
                    name="proj-repo-url"
                    type="url"
                    value={formData.repoUrl}
                    onChange={(e) => setFormData({ ...formData, repoUrl: e.target.value })}
                    placeholder="https://github.com/org/repo"
                    className={`${modalFieldClass} text-xs font-mono`}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="proj-cover" className="text-xs font-bold text-slate-600 dark:text-zinc-300 uppercase mb-1 block">URL da Imagem / Capa (Opcional)</label>
                <input
                  id="proj-cover"
                  name="proj-cover"
                  type="url"
                  value={formData.coverImage}
                  onChange={(e) => setFormData({ ...formData, coverImage: e.target.value })}
                  placeholder="https://exemplo.com/imagem.png"
                  className={`${modalFieldClass} text-xs font-mono`}
                />
              </div>

              <div className="flex gap-3 pt-4 border-t border-slate-100 dark:border-zinc-800">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setIsModalOpen(false)}
                  className="flex-1 min-h-[44px] bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-700 dark:text-zinc-200 rounded-xl font-bold hover:bg-slate-50 dark:hover:bg-zinc-800 transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50 text-sm"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="flex-1 min-h-[44px] bg-brand hover:bg-brand-dark text-brand-fg rounded-xl font-bold shadow-sm transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand flex items-center justify-center gap-2 disabled:opacity-50 text-sm"
                >
                  {saving ? <RefreshCcw size={18} className="animate-spin" aria-hidden="true" /> : null}
                  {saving
                    ? (editingProjectId ? 'Salvando…' : 'Criando Projeto…')
                    : (editingProjectId ? 'Salvar Alterações' : 'Salvar e Iniciar')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default ProjectsPage;
