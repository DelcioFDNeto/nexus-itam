// src/services/taskService.js
import { db } from './firebase';
import {
  collection, addDoc, updateDoc, deleteDoc, doc, getDocs, query, where, serverTimestamp,
} from 'firebase/firestore';

const taskCollection = collection(db, 'tasks');

const toMs = (value) => {
  if (!value) return 0;
  if (typeof value?.toMillis === 'function') return value.toMillis();
  if (typeof value?.toDate === 'function') return value.toDate().getTime();
  if (typeof value?.seconds === 'number') return value.seconds * 1000;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? 0 : parsed;
};

const sortByCreatedDesc = (list) =>
  [...list].sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt));

const getDocsResilient = async (q) => {
  try {
    return await getDocs(q);
  } catch (err) {
    const code = String(err?.code || '').toLowerCase();
    if (code === 'resource-exhausted' || code === 'unavailable' || code === 'failed-precondition') {
      const mod = await import('firebase/firestore');
      if (typeof mod.getDocsFromCache === 'function') {
        try {
          return await mod.getDocsFromCache(q);
        } catch {
          // cache vazio
        }
      }
    }
    throw err;
  }
};

export const getTasks = async (tenantId) => {
  if (!tenantId) return [];
  const q = query(taskCollection, where('tenantId', '==', tenantId));
  const snapshot = await getDocsResilient(q);
  return sortByCreatedDesc(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
};

export const getTasksByProject = async (tenantId, projectId) => {
  if (!tenantId || !projectId) return [];
  const q = query(
    taskCollection,
    where('tenantId', '==', tenantId),
    where('projectId', '==', projectId),
  );
  const snapshot = await getDocsResilient(q);
  return sortByCreatedDesc(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
};

// Agora aceita projectId dentro do objeto task
export const addTask = async (task) => {
  if (!task.tenantId) {
    throw new Error('Não é possível adicionar uma tarefa sem especificar o inquilino (tenantId).');
  }
  const ref = await addDoc(taskCollection, {
    ...task,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
};

export const updateTask = async (id, updatedFields) => {
  const taskDoc = doc(db, 'tasks', id);
  await updateDoc(taskDoc, {
    ...updatedFields,
    updatedAt: serverTimestamp(),
  });
};

export const deleteTask = async (id) => {
  const taskDoc = doc(db, 'tasks', id);
  await deleteDoc(taskDoc);
};
