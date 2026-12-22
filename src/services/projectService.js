// src/services/projectService.js
import { db } from './firebase';
import {
  collection, addDoc, updateDoc, deleteDoc, doc, getDoc, getDocs,
  query, orderBy, where, collectionGroup, serverTimestamp, arrayUnion, writeBatch,
} from 'firebase/firestore';
import { normalizeProgress, sortProjects } from '../utils/projects';

const projectCollection = collection(db, 'projects');

const isCacheFallbackError = (err) => {
  const code = String(err?.code || '').toLowerCase();
  return code === 'resource-exhausted' || code === 'unavailable' || code === 'failed-precondition';
};

const getDocsResilient = async (q) => {
  try {
    return await getDocs(q);
  } catch (err) {
    if (isCacheFallbackError(err)) {
      const mod = await import('firebase/firestore');
      if (typeof mod.getDocsFromCache === 'function') {
        try {
          return await mod.getDocsFromCache(q);
        } catch {
          // cache vazio: propaga erro original
        }
      }
    }
    throw err;
  }
};

const getDocResilient = async (ref) => {
  try {
    return await getDoc(ref);
  } catch (err) {
    if (isCacheFallbackError(err)) {
      const mod = await import('firebase/firestore');
      if (typeof mod.getDocFromCache === 'function') {
        try {
          return await mod.getDocFromCache(ref);
        } catch {
          // cache vazio: propaga erro original
        }
      }
    }
    throw err;
  }
};

const normalizeProjectDoc = (snapDoc) => {
  const data = snapDoc.data() || {};
  return {
    id: snapDoc.id,
    ...data,
    progress: normalizeProgress(data.progress, data.status),
  };
};

export const createProject = async (data) => {
  if (!data.tenantId) {
    throw new Error('Não é possível criar um projeto sem especificar o inquilino (tenantId).');
  }
  return await addDoc(projectCollection, {
    ...data,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
    progress: normalizeProgress(data.progress ?? 0, data.status),
  });
};

export const getProjects = async (tenantId) => {
  if (!tenantId) return [];
  // Consulta apenas por tenantId e ordena no cliente: imune a indice composto ausente
  // e garante que projetos antigos sem createdAt tambem aparecam.
  const q = query(projectCollection, where('tenantId', '==', tenantId));
  const snapshot = await getDocsResilient(q);
  const items = snapshot.docs.map(normalizeProjectDoc);
  return sortProjects(items, 'recent');
};

export const getProject = async (id) => {
  if (!id) return null;
  const docRef = doc(db, 'projects', id);
  const snap = await getDocResilient(docRef);
  if (!snap.exists()) return null;
  return normalizeProjectDoc(snap);
};

export const getGlobalProjects = async () => {
  const q = query(collectionGroup(db, 'projects'), orderBy('createdAt', 'desc'));
  const snapshot = await getDocsResilient(q);
  return snapshot.docs.map(normalizeProjectDoc);
};

export const updateProject = async (id, data) => {
  const docRef = doc(db, 'projects', id);
  const payload = { ...data };
  if ('progress' in payload) {
    payload.progress = normalizeProgress(payload.progress, payload.status);
  }
  await updateDoc(docRef, {
    ...payload,
    updatedAt: serverTimestamp(),
  });
};

export const addProjectLog = async (id, logEntry) => {
  const docRef = doc(db, 'projects', id);
  await updateDoc(docRef, {
    changelog: arrayUnion(logEntry),
    updatedAt: serverTimestamp(),
  });
};

export const setProjectLogs = async (id, changelog) => {
  const docRef = doc(db, 'projects', id);
  await updateDoc(docRef, {
    changelog,
    updatedAt: serverTimestamp(),
  });
};

export const deleteProject = async (id, tenantId) => {
  const docRef = doc(db, 'projects', id);
  await deleteDoc(docRef);

  // Desvincular tarefas atreladas a este projeto
  try {
    const taskConstraints = [where('projectId', '==', id)];
    if (tenantId) {
      taskConstraints.unshift(where('tenantId', '==', tenantId));
    }
    const q = query(collection(db, 'tasks'), ...taskConstraints);
    const snap = await getDocs(q);
    if (!snap.empty) {
      const batch = writeBatch(db);
      snap.docs.forEach((d) => {
        batch.update(d.ref, { projectId: null, projectName: null, updatedAt: serverTimestamp() });
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn('Erro ao desvincular tarefas do projeto excluído:', err);
  }
};
