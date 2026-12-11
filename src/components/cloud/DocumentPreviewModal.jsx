// src/components/cloud/DocumentPreviewModal.jsx
// =============================================================================
// Visualizador Online Nativo (PDF Canvas, Word .docx/.doc, Excel .xlsx/.csv,
// Imagem, Vídeo, Áudio e Texto) para o Nexus Cloud Vault (Console Admin)
// =============================================================================
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  File as FileIcon,
  FileSpreadsheet,
  Loader2,
  Monitor,
  Search,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  classifyPreviewKind,
  openPdfPreviewDocument,
  parseExcelPreview,
  parseWordPreview,
} from '../../utils/documentPreview';

function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 ** 3) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / 1024 ** 3).toFixed(2)} GB`;
}

export default function DocumentPreviewModal({
  previewInfo,
  onClose,
  onDownload,
  onOpenSheet,
  onOpenDesktopEdit,
}) {
  const [zoom, setZoom] = useState(1);
  const [parseLoading, setParseLoading] = useState(false);
  const [parseError, setParseError] = useState('');

  // Word
  const [wordHtml, setWordHtml] = useState('');
  const [wordNote, setWordNote] = useState('');

  // Excel
  const [excelSheets, setExcelSheets] = useState([]);
  const [excelTabIdx, setExcelTabIdx] = useState(0);
  const [excelSearch, setExcelSearch] = useState('');

  // PDF Canvas
  const [pdfPages, setPdfPages] = useState([]);
  const [pdfTotalPages, setPdfTotalPages] = useState(0);
  const [pdfTruncated, setPdfTruncated] = useState(false);
  const [pdfFallbackIframe, setPdfFallbackIframe] = useState(false);
  const pdfHandleRef = useRef(null);
  const pdfCanvasesRef = useRef(new Map());

  const node = previewInfo?.node || null;
  const contentType = previewInfo?.contentType || node?.mimeType || 'application/octet-stream';
  const kind = useMemo(
    () => previewInfo?.kind || classifyPreviewKind(node?.name || '', contentType),
    [previewInfo?.kind, node?.name, contentType],
  );

  // Carrega parsers nativos de Word, Excel e PDF ao trocar de arquivo
  useEffect(() => {
    let cancelled = false;

    const cleanupPdf = () => {
      if (pdfHandleRef.current) {
        pdfHandleRef.current.destroy();
        pdfHandleRef.current = null;
      }
      pdfCanvasesRef.current.clear();
    };

    cleanupPdf();
    setZoom(1);
    setParseError('');
    setWordHtml('');
    setWordNote('');
    setExcelSheets([]);
    setExcelTabIdx(0);
    setExcelSearch('');
    setPdfPages([]);
    setPdfTotalPages(0);
    setPdfTruncated(false);
    setPdfFallbackIframe(false);

    if (!previewInfo || previewInfo.loading) {
      setParseLoading(Boolean(previewInfo?.loading));
      return cleanupPdf;
    }

    const resolveBuffer = async () => {
      if (previewInfo.arrayBuffer && previewInfo.arrayBuffer.byteLength > 0) {
        return previewInfo.arrayBuffer;
      }
      if (previewInfo.blob && typeof previewInfo.blob.arrayBuffer === 'function') {
        return previewInfo.blob.arrayBuffer();
      }
      return null;
    };

    const run = async () => {
      if (kind !== 'word' && kind !== 'excel' && kind !== 'pdf') {
        setParseLoading(false);
        return;
      }

      setParseLoading(true);
      try {
        const rawBuf = await resolveBuffer();
        if (cancelled) return;

        if (!rawBuf || rawBuf.byteLength === 0) {
          if (kind === 'pdf' && previewInfo.objectUrl) {
            setPdfFallbackIframe(true);
          } else {
            setParseError('Arquivo vazio ou sem conteúdo legível para visualização.');
          }
          return;
        }

        if (kind === 'word') {
          const parsed = await parseWordPreview(rawBuf, node?.name || '');
          if (cancelled) return;
          setWordHtml(parsed.html || '');
          setWordNote(parsed.note || '');
        } else if (kind === 'excel') {
          const parsed = await parseExcelPreview(rawBuf, node?.name || '');
          if (cancelled) return;
          setExcelSheets(parsed.sheets || []);
          setExcelTabIdx(0);
        } else if (kind === 'pdf') {
          try {
            const handle = await openPdfPreviewDocument(rawBuf);
            if (cancelled) {
              handle.destroy();
              return;
            }
            pdfHandleRef.current = handle;
            setPdfTotalPages(handle.numPages);
            setPdfTruncated(handle.truncated);
            setPdfPages(Array.from({ length: handle.renderablePages }, (_, idx) => idx + 1));
            setPdfFallbackIframe(false);
          } catch {
            if (!cancelled) {
              setPdfFallbackIframe(true);
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setParseError(err?.message || 'Não foi possível renderizar este arquivo online.');
        }
      } finally {
        if (!cancelled) setParseLoading(false);
      }
    };

    run();
    return () => {
      cancelled = true;
      cleanupPdf();
    };
  }, [previewInfo, kind, node?.name]);

  // Renderiza páginas PDF em Canvas HiDPI quando páginas ou zoom mudam
  useEffect(() => {
    if (kind !== 'pdf' || pdfFallbackIframe || pdfPages.length === 0 || !pdfHandleRef.current) return;
    let cancelled = false;
    const handle = pdfHandleRef.current;

    (async () => {
      for (const pageNum of pdfPages) {
        if (cancelled) return;
        const canvas = pdfCanvasesRef.current.get(pageNum);
        if (!canvas) continue;
        try {
          await handle.renderPage(pageNum, canvas, 1.15 * zoom);
        } catch {
          if (!cancelled) {
            setPdfFallbackIframe(true);
            return;
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [kind, pdfFallbackIframe, pdfPages, zoom]);

  // Fecha com ESC
  useEffect(() => {
    if (!previewInfo) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewInfo, onClose]);

  const activeExcelSheet = excelSheets[excelTabIdx] || excelSheets[0] || null;

  const filteredExcelRows = useMemo(() => {
    if (!activeExcelSheet) return [];
    const q = excelSearch.trim().toLowerCase();
    if (!q) return activeExcelSheet.rows;
    return activeExcelSheet.rows.filter((row) =>
      row.cells.some((c) => String(c || '').toLowerCase().includes(q)),
    );
  }, [activeExcelSheet, excelSearch]);

  if (!previewInfo || !node) return null;

  const canZoom = (kind === 'pdf' && !pdfFallbackIframe) || kind === 'word';
  const isSpreadsheet = kind === 'excel';
  const canEditDesktop =
    Boolean(onOpenDesktopEdit) &&
    node.effectiveAccess !== 'viewer_online' &&
    (kind === 'word' || kind === 'excel');

  return (
    <div
      data-testid="file-preview-modal"
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4"
      onClick={() => onClose?.()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-6xl h-[92vh] rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-[#111113] shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50 dark:bg-zinc-900 shrink-0">
          <div className="min-w-0">
            <span className="text-xs sm:text-sm font-black text-slate-900 dark:text-white truncate block">
              Visualização Online — {node.name}
            </span>
            <span className="text-[11px] font-mono text-slate-500 dark:text-zinc-400">
              {formatBytes(node.sizeBytes ?? node.size_bytes)}
              {kind === 'pdf' && pdfTotalPages > 0 ? ` • ${pdfTotalPages} página(s)` : ''}
              {kind === 'excel' && excelSheets.length > 0 ? ` • ${excelSheets.length} aba(s)` : ''}
              {kind === 'word' ? ' • Documento Word' : ''}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {canZoom && (
              <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 overflow-hidden">
                <button
                  type="button"
                  title="Diminuir zoom"
                  onClick={() => setZoom((z) => Math.max(0.6, Number((z - 0.15).toFixed(2))))}
                  className="px-2 py-1.5 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
                >
                  <ZoomOut size={14} />
                </button>
                <span className="px-2 text-[11px] font-mono font-bold text-slate-700 dark:text-zinc-200 tabular-nums">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  title="Aumentar zoom"
                  onClick={() => setZoom((z) => Math.min(2.2, Number((z + 0.15).toFixed(2))))}
                  className="px-2 py-1.5 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
                >
                  <ZoomIn size={14} />
                </button>
              </div>
            )}

            {isSpreadsheet && onOpenSheet && (
              <button
                type="button"
                onClick={() => {
                  const target = node;
                  onClose?.();
                  onOpenSheet(target);
                }}
                className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5"
              >
                <FileSpreadsheet size={13} />
                <span>Editar Ao Vivo</span>
              </button>
            )}

            {canEditDesktop && (
              <button
                type="button"
                onClick={() => {
                  const target = node;
                  onClose?.();
                  onOpenDesktopEdit(target);
                }}
                className="px-3 py-1.5 rounded-lg border border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20 text-xs font-bold flex items-center gap-1.5"
              >
                <Monitor size={13} />
                <span>Editar no PC</span>
              </button>
            )}

            {node.effectiveAccess !== 'viewer_online' && (
              <button
                type="button"
                onClick={() => onDownload?.(node)}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-700 text-xs font-bold flex items-center gap-1.5 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800"
              >
                <Download size={13} />
                <span>Baixar</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onClose?.()}
              className="px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-600 dark:text-rose-400 text-xs font-bold"
            >
              Fechar Preview
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-auto bg-slate-100/80 dark:bg-zinc-950 p-4 flex flex-col">
          {parseLoading || previewInfo.loading ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-slate-500 dark:text-zinc-400">
              <Loader2 size={28} className="animate-spin text-brand" />
              <p className="text-xs font-semibold">Carregando visualização online...</p>
            </div>
          ) : parseError ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center max-w-md mx-auto">
              <AlertTriangle size={34} className="text-amber-500" />
              <p className="text-sm font-bold text-slate-800 dark:text-zinc-100">
                Não foi possível renderizar o arquivo
              </p>
              <p className="text-xs text-slate-500 dark:text-zinc-400">{parseError}</p>
            </div>
          ) : kind === 'word' ? (
            <div className="flex-1 overflow-auto flex flex-col items-center gap-3 py-2">
              {wordNote && (
                <div className="w-full max-w-4xl rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200">
                  {wordNote}
                </div>
              )}
              <div
                data-testid="word-preview-sheet"
                style={{ fontSize: `${Math.round(14 * zoom)}px` }}
                className="nexus-word-sheet w-full max-w-4xl bg-white text-slate-900 rounded-xl shadow-lg border border-slate-200 px-8 sm:px-12 py-10 leading-relaxed"
                // Sanitizado estritamente por sanitizeWordHtml (allowlist de tags e atributos seguros)
                dangerouslySetInnerHTML={{ __html: wordHtml }}
              />
            </div>
          ) : kind === 'excel' ? (
            <div className="flex-1 flex flex-col min-h-0 gap-3">
              {/* Barra de abas + busca */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {excelSheets.map((sheet, idx) => (
                    <button
                      key={`${sheet.name}-${idx}`}
                      type="button"
                      onClick={() => setExcelTabIdx(idx)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                        idx === excelTabIdx
                          ? 'bg-emerald-600 text-white shadow-sm'
                          : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border border-slate-200 dark:border-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-800'
                      }`}
                    >
                      {sheet.name}
                    </button>
                  ))}
                </div>
                <div className="relative min-w-[200px]">
                  <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={excelSearch}
                    onChange={(e) => setExcelSearch(e.target.value)}
                    placeholder="Filtrar células..."
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
                  />
                </div>
              </div>

              {activeExcelSheet?.truncated && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                  Exibindo até 500 linhas × 40 colunas ({activeExcelSheet.totalRows}×{activeExcelSheet.totalCols} no arquivo completo).
                </div>
              )}

              <div className="flex-1 overflow-auto rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-inner">
                <table className="min-w-full border-collapse text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300">
                    <tr>
                      <th className="sticky left-0 z-20 w-12 px-2 py-1.5 border border-slate-200 dark:border-zinc-700 bg-slate-200/80 dark:bg-zinc-800 font-mono text-[10px] text-center">
                        #
                      </th>
                      {(activeExcelSheet?.colHeaders || []).map((col) => (
                        <th
                          key={col}
                          className="px-3 py-1.5 border border-slate-200 dark:border-zinc-700 font-mono text-[11px] font-bold text-left whitespace-nowrap"
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredExcelRows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={(activeExcelSheet?.colHeaders?.length || 1) + 1}
                          className="p-6 text-center text-slate-400"
                        >
                          Nenhuma célula encontrada.
                        </td>
                      </tr>
                    ) : (
                      filteredExcelRows.map((row) => (
                        <tr
                          key={row.rowNumber}
                          className="hover:bg-emerald-50/50 dark:hover:bg-emerald-950/20"
                        >
                          <td className="sticky left-0 px-2 py-1 border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900 font-mono text-[10px] text-slate-400 text-center">
                            {row.rowNumber}
                          </td>
                          {row.cells.map((cell, ci) => (
                            <td
                              key={ci}
                              className="px-3 py-1.5 border border-slate-200 dark:border-zinc-800 text-slate-800 dark:text-zinc-200 whitespace-nowrap max-w-[320px] truncate"
                              title={cell}
                            >
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : kind === 'pdf' ? (
            pdfFallbackIframe && previewInfo.objectUrl ? (
              <iframe
                src={previewInfo.objectUrl}
                title={node.name}
                className="w-full flex-1 rounded-xl bg-white border border-slate-200 dark:border-zinc-800"
              />
            ) : (
              <div className="flex-1 overflow-auto flex flex-col items-center gap-4 py-2">
                {pdfTruncated && (
                  <div className="w-full max-w-4xl rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-800 dark:text-amber-200">
                    Exibindo as primeiras {pdfPages.length} de {pdfTotalPages} páginas na visualização rápida.
                  </div>
                )}
                {pdfPages.map((pageNum) => (
                  <div
                    key={pageNum}
                    className="bg-white rounded-lg shadow-lg border border-slate-200 overflow-hidden"
                  >
                    <canvas
                      ref={(el) => {
                        if (el) pdfCanvasesRef.current.set(pageNum, el);
                        else pdfCanvasesRef.current.delete(pageNum);
                      }}
                      className="block"
                    />
                  </div>
                ))}
              </div>
            )
          ) : kind === 'image' && previewInfo.objectUrl ? (
            <div className="flex-1 flex items-center justify-center">
              <img
                src={previewInfo.objectUrl}
                alt={node.name}
                className="max-w-full max-h-[78vh] rounded-lg object-contain shadow-lg"
              />
            </div>
          ) : kind === 'video' && previewInfo.objectUrl ? (
            <div className="flex-1 flex items-center justify-center">
              <video src={previewInfo.objectUrl} controls className="max-w-full max-h-[78vh] rounded-lg" />
            </div>
          ) : kind === 'audio' && previewInfo.objectUrl ? (
            <div className="flex-1 flex items-center justify-center">
              <audio src={previewInfo.objectUrl} controls className="w-full max-w-md" />
            </div>
          ) : typeof previewInfo.textContent === 'string' ? (
            <pre className="w-full flex-1 overflow-auto rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 p-4 text-xs font-mono text-slate-800 dark:text-zinc-200 whitespace-pre-wrap">
              {previewInfo.textContent}
            </pre>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center space-y-2 py-8">
              <FileIcon size={36} className="mx-auto text-slate-400" />
              <p className="text-xs font-semibold text-slate-600 dark:text-zinc-300">
                Pré-visualização visual não disponível para este formato ({contentType}).
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
