import { CRDTStore } from './store/crdt';
import { CanvasEngine } from './canvas/controller';
import { CollaborativeToolbar } from './components/toolbar';
import { TelemetryHUD } from './components/telemetry';
import { SyncDebuggerDrawer } from './components/syncDebugger';
import { WorkflowEngine } from './workflow/engine';
import { WorkflowGenerator } from './workflow/generator';
import { WorkflowUi } from './components/workflowUi';
import { CollaborationUi } from './components/collaborationUi';
import { LayersPanel } from './components/layersPanel';
import { PresentationMode } from './components/presentationMode';
import { AIAssistant } from './ai/assistant';
import { AiDrawer } from './components/aiDrawer';
import { ExportImportManager } from './utils/exportImport';
import type { ElementType } from './types/canvas';

interface AppInstance {
  store: CRDTStore;
  engine: CanvasEngine;
  toolbar: CollaborativeToolbar;
  hud: TelemetryHUD;
  container: HTMLElement;
  textEditorOverlay: HTMLTextAreaElement;
  activeEditingId: string | null;
}

class CollaborativeCanvasApp {
  private primaryApp!: AppInstance;
  private secondaryApp: AppInstance | null = null;
  private syncDrawer!: SyncDebuggerDrawer;
  private workflowEngine: WorkflowEngine;
  private workflowGenerator: WorkflowGenerator;
  private workflowUi!: WorkflowUi;
  private collabUi!: CollaborationUi;
  private layersPanel!: LayersPanel;
  private presentationMode!: PresentationMode;
  private aiAssistant!: AIAssistant;
  private aiDrawer!: AiDrawer;

  private isDualMode = false;
  private activeClient: 'primary' | 'secondary' = 'primary';
  private spawnCounter = 0;
  private deferredPwaPrompt: any = null;

  constructor() {
    this.workflowEngine = new WorkflowEngine();
    this.workflowGenerator = new WorkflowGenerator();
    this.setupPwaInstall();
    this.initPrimaryClient();
    this.setupGlobalShortcuts();
  }

  private setupPwaInstall(): void {
    window.addEventListener('beforeinstallprompt', (e: Event) => {
      e.preventDefault();
      this.deferredPwaPrompt = e;
    });
  }

  private initPrimaryClient(): void {
    const mainContainer = document.getElementById('primaryCanvasContainer')!;
    const toolbarContainer = document.getElementById('primaryToolbarContainer')!;
    const hudContainer = document.getElementById('primaryHudContainer')!;
    const textEditor = document.getElementById('textEditorOverlay') as HTMLTextAreaElement;

    // Parse room name from URL query parameter (e.g. ?room=team-standup)
    const urlParams = new URLSearchParams(window.location.search);
    const roomParam = urlParams.get('room') || 'hackathon';
    const userNameParam = urlParams.get('user') || 'Alice (Client A)';

    const store = new CRDTStore({
      roomName: roomParam,
      userName: userNameParam,
      userColor: '#3b82f6',
      enableWebrtc: false
    });

    const engine = new CanvasEngine({
      onElementMoved: (id, x, y) => {
        store.updateElementPosition(id, x, y);
      },
      onElementResized: (id, x, y, width, height) => {
        store.updateElement(id, { x, y, width, height });
      },
      onElementRotated: (id, rotation) => {
        store.updateElement(id, { rotation });
      },
      onDragStart: () => store.stopCapturing(),
      onDragEnd: () => store.stopCapturing(),
      onRequestEdit: (id) => this.openTextEditor(this.primaryApp, id),
      onResolveConflict: (id, keepOther) => {
        store.resolveConflict(id, keepOther);
        this.showToast(keepOther ? 'Restored local alternative value' : 'Kept merged value', 'info');
      },
      onStatsUpdate: (stats) => {
        this.primaryApp?.hud.setStats(stats);
      },
      onCursorMove: (x, y, sel) => {
        store.updateCursor(x, y, sel);
        if (this.isDualMode && this.secondaryApp) {
          const peers = new Map<number, UserPresence>();
          peers.set(1001, {
            name: userNameParam,
            color: '#3b82f6',
            cursor: { x: Math.round(x), y: Math.round(y) },
            selectedIds: sel
          });
          this.secondaryApp.engine.setPeers(peers);
        }
      },
      onCreateConnector: (fromId, toId) => {
        store.createElement('connector', 0, 0, '', '#60a5fa', 0, 0, fromId, toId);
        engine.setTool('select');
        toolbar.setTool('select');
      },
      onSelectionChange: (selectedIds) => {
        this.primaryApp?.toolbar.updateSelectionState(selectedIds.length > 0, selectedIds.length);
        this.collabUi?.setActiveElement(selectedIds[0] || null);
      }
    });

    const primaryPane = document.getElementById('primaryClientPanel');
    primaryPane?.addEventListener('pointerenter', () => { this.activeClient = 'primary'; });
    primaryPane?.addEventListener('pointerdown', () => { this.activeClient = 'primary'; });

    this.syncDrawer = new SyncDebuggerDrawer(store);
    this.collabUi = new CollaborationUi(store, {
      onSelectElement: (id) => engine.setSelectedId(id),
      onFocusCamera: (x, y) => engine.setCamera(x, y, engine.getCamera().zoom)
    });
    this.layersPanel = new LayersPanel(store, {
      onSelectElement: (id) => engine.setSelectedId(id),
      onFocusElement: (id) => engine.fitToContent([id])
    });
    this.presentationMode = new PresentationMode(engine, store);
    this.aiAssistant = new AIAssistant(store);
    this.aiDrawer = new AiDrawer(store, this.aiAssistant, {
      onShowToast: (msg, type) => this.showToast(msg, type)
    });

    const toolbar = new CollaborativeToolbar(toolbarContainer, {
      onToolSelect: (tool) => engine.setTool(tool),
      onAddElement: (type, color) => this.handleAddElement(store, engine, type, color),
      onColorChange: (color) => {
        const selIds = engine.getSelectedIds();
        selIds.forEach((id) => store.updateElementColor(id, color));
      },
      onUndo: () => store.undo(),
      onRedo: () => store.redo(),
      onDeleteSelected: () => {
        const selIds = engine.getSelectedIds();
        if (selIds.length > 0) store.deleteElements(selIds);
      },
      onDuplicateSelected: () => {
        const selIds = engine.getSelectedIds();
        if (selIds.length > 0) {
          const newIds = store.duplicateElements(selIds);
          engine.setSelectedIds(newIds);
          this.showToast(`Duplicated ${newIds.length} element(s)`, 'success');
        }
      },
      onGroupSelected: () => {
        const selIds = engine.getSelectedIds();
        if (selIds.length > 1) {
          const gid = store.groupElements(selIds);
          this.showToast(`Grouped ${selIds.length} items (ID: ${gid.slice(0, 8)})`, 'success');
        }
      },
      onUngroupSelected: () => {
        const selId = engine.getSelectedId();
        if (selId) {
          const el = store.getAllElements().get(selId);
          if (el?.groupId) {
            store.ungroupElements(el.groupId);
            this.showToast('Elements ungrouped', 'info');
          }
        }
      },
      onAlign: (alignment) => {
        const selIds = engine.getSelectedIds();
        if (selIds.length > 1) {
          store.alignElements(selIds, alignment);
          this.showToast(`Aligned ${alignment}`, 'info');
        }
      },
      onDistribute: (dir) => {
        const selIds = engine.getSelectedIds();
        if (selIds.length > 2) {
          store.distributeElements(selIds, dir);
          this.showToast(`Distributed ${dir}`, 'info');
        }
      },
      onBringToFront: () => {
        const selId = engine.getSelectedId();
        if (selId) store.bringToFront(selId);
      },
      onSendToBack: () => {
        const selId = engine.getSelectedId();
        if (selId) store.sendToBack(selId);
      },
      onToggleSnapGrid: () => {
        const on = engine.toggleSnapToGrid();
        this.showToast(on ? 'Snap to Grid: ON (20px)' : 'Snap to Grid: OFF', 'info');
        return on;
      },
      onToggleLayers: () => this.layersPanel.toggle(),
      onToggleAi: () => this.aiDrawer.toggle(),
      onToggleComments: () => this.collabUi.togglePanel('comments'),
      onToggleVoting: () => this.collabUi.togglePanel('voting'),
      onToggleTasks: () => this.collabUi.togglePanel('tasks'),
      onToggleTimeline: () => this.collabUi.togglePanel('timeline'),
      onStartPresentation: () => this.presentationMode.startPresentation(),
      onSpawn500: (count) => {
        const cam = engine.getCamera();
        store.spawnStressTest(count, cam.x, cam.y);
      },
      onClearBoard: () => store.clearAll(),
      onToggleDualClient: () => this.toggleDualMode(),
      onResetView: () => engine.setCamera(0, 0, 1.0),
      onToggleDebugger: () => this.syncDrawer.toggle(),
      onFitContent: () => engine.fitToContent(),
      onToggleMinimap: () => {
        const on = engine.toggleMinimap();
        this.showToast(on ? 'Minimap Enabled' : 'Minimap Hidden', 'info');
      },
      onExportPNG: async () => {
        const url = await engine.exportToPNG();
        const a = document.createElement('a');
        a.href = url;
        a.download = `canvas_export_${Date.now()}.png`;
        a.click();
        this.showToast('Canvas Exported to PNG', 'success');
      },
      onExportSVG: () => {
        const svg = ExportImportManager.exportToSVG(Array.from(store.getAllElements().values()));
        ExportImportManager.triggerDownload(svg, `canvas_vector_${Date.now()}.svg`, 'image/svg+xml');
        this.showToast('Canvas Exported to SVG Vector', 'success');
      },
      onExportPDF: () => {
        window.print();
      },
      onExportMarkdown: () => {
        const md = store.exportToMarkdown();
        ExportImportManager.triggerDownload(md, `canvas_notes_${Date.now()}.md`, 'text/markdown');
        this.showToast('Notes Exported to Markdown', 'success');
      },
      onExportJSON: () => {
        const json = ExportImportManager.exportToJSON(store);
        ExportImportManager.triggerDownload(json, `canvas_board_${Date.now()}.json`, 'application/json');
        this.showToast('Board Exported to JSON', 'success');
      },
      onExportCSV: () => {
        const csv = ExportImportManager.exportTasksToCSV(Array.from(store.getAllElements().values()));
        ExportImportManager.triggerDownload(csv, `canvas_tasks_${Date.now()}.csv`, 'text/csv');
        this.showToast('Tasks Exported to CSV', 'success');
      },
      onImportJSON: () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json';
        input.onchange = (e) => {
          const file = (e.target as HTMLInputElement).files?.[0];
          if (file) {
            const reader = new FileReader();
            reader.onload = (loadEvt) => {
              const content = loadEvt.target?.result as string;
              if (content) {
                const res = ExportImportManager.importFromJSON(content, store, false);
                if (res.success) {
                  this.showToast(`Imported ${res.importedCount} elements onto canvas!`, 'success');
                } else {
                  this.showToast(`Import error: ${res.error}`, 'danger');
                }
              }
            };
            reader.readAsText(file);
          }
        };
        input.click();
      },
      onShare: () => {
        if (navigator.clipboard) {
          navigator.clipboard.writeText(window.location.href);
          this.showToast('Shareable room URL copied to clipboard!', 'success');
        }
      },
      onInstallApp: () => {
        if (this.deferredPwaPrompt) {
          this.deferredPwaPrompt.prompt();
          this.deferredPwaPrompt.userChoice.then((choice: any) => {
            if (choice.outcome === 'accepted') {
              this.showToast('CollabCanvas installed as native app!', 'success');
            }
            this.deferredPwaPrompt = null;
          });
        } else {
          this.showToast('App is ready! Use your browser address bar icon or Menu to install.', 'info');
        }
      }
    });

    // Workflow Engine & UI Subsystem
    this.workflowUi = new WorkflowUi(
      this.workflowEngine,
      this.workflowGenerator,
      {
        onRunSimulation: async (mode) => {
          this.showToast(
            `Starting ${mode === 'dry-run' ? 'Dry-Run Simulation' : 'Live Run'} across DAG nodes...`,
            'info'
          );
          const elements = Array.from(store.getAllElements().values());
          const result = await this.workflowEngine.runSimulation(mode, elements, (elId, status) => {
            const color = status === 'completed' ? '#34d399' : status === 'failed' ? '#ef4444' : '#60a5fa';
            store.updateElementColor(elId, color);
          });

          this.workflowUi.setExecutionResult(result);

          if (result.success) {
            this.showToast(`Execution succeeded! ${result.stepsCompleted}/${result.totalSteps} steps completed.`, 'success');
          } else {
            this.showToast(`Step failed: ${result.error}. Routed to Dead-Letter Inbox.`, 'danger');
            this.workflowUi.updateDlqBadge();
          }
        },
        onToggleChaos: (enabled) => {
          this.showToast(`Chaos Fault Injection: ${enabled ? 'ENABLED' : 'DISABLED'}`, enabled ? 'danger' : 'info');
        },
        onReplayDlq: async (dlqId) => {
          this.showToast('Replaying failed execution step with real backend retry...', 'info');
          const outcome = await this.workflowEngine.replayDeadLetter(dlqId, (elId, status) => {
            const color = status === 'completed' ? '#34d399' : '#ef4444';
            store.updateElementColor(elId, color);
          });
          if (outcome.success) {
            this.showToast('Dead-letter action replayed and recovered successfully!', 'success');
          } else {
            this.showToast(`Replay failed: ${outcome.error}`, 'danger');
          }
          this.workflowUi.updateDlqBadge();
          return outcome.success;
        },
        onGenerateTemplate: (key) => {
          this.workflowGenerator.generate(key, store);
          this.showToast(`Generated ${key} template non-destructively on canvas!`, 'success');
        },
        onGenerateAiPrompt: (prompt) => {
          this.workflowGenerator.generateFromPrompt(prompt, store);
          this.showToast('Generated connected workflow pipeline from prompt!', 'success');
        }
      },
      this.aiAssistant
    );

    window.addEventListener('restore-snapshot', (e: Event) => {
      const { id } = (e as CustomEvent).detail;
      const ok = store.restoreSnapshot(id);
      if (ok) this.showToast('Snapshot Restored (Undoable via Ctrl+Z)', 'success');
    });

    const hud = new TelemetryHUD(hudContainer, {
      onToggleConnection: () => store.toggleConnection(),
      onToggleCulling: (enabled) => engine.setCullingEnabled(enabled)
    });

    this.primaryApp = {
      store,
      engine,
      toolbar,
      hud,
      container: mainContainer,
      textEditorOverlay: textEditor,
      activeEditingId: null
    };

    engine.init(mainContainer);
    engine.setLocalUser(userNameParam, '#3b82f6');

    document.getElementById('btnFitFooter')?.addEventListener('click', () => {
      engine.fitToContent();
      this.showToast('Framed whole process to screen', 'info');
    });

    // Bind Yjs changes to Engine
    store.onElementsChange((elements) => {
      engine.setElements(elements);
      if (this.primaryApp.activeEditingId && !elements.has(this.primaryApp.activeEditingId)) {
        this.closeTextEditor(this.primaryApp);
      }
    });

    store.onStatusChange((status) => {
      hud.setConnectionStatus(status);
    });

    store.onAwarenessChange((peers) => {
      engine.setPeers(peers);
    });

    window.addEventListener('create-connector', (e: Event) => {
      const { fromId, toId } = (e as CustomEvent).detail;
      store.createElement('connector', 0, 0, '', '#60a5fa', 0, 0, fromId, toId);
      engine.setTool('select');
      toolbar.setTool('select');
    });

    window.addEventListener('insert-image-element', (e: Event) => {
      const { x, y, imageUrl, caption } = (e as CustomEvent).detail;
      store.createElement('image', x, y, caption || 'Image', '#ffffff', 280, 200, undefined, undefined, {
        imageUrl,
        imageCaption: caption
      });
      this.showToast('Image inserted onto canvas', 'success');
    });

    engine.onCameraChange(() => {
      this.updateEditorPosition(this.primaryApp);
    });

    // Seed starter content if board is completely empty
    store.whenSynced().then((synced) => {
      this.updateBrandBadge(synced);
      if (store.getAllElements().size === 0) {
        const id1 = store.createElement(
          'sticky',
          -260,
          -100,
          'CollabCanvas 2.0 — AI-Powered Collaborative Workspace',
          '#fef08a',
          260,
          140
        );
        const id2 = store.createElement(
          'sticky',
          80,
          -100,
          'Offline-First CRDT: Edit concurrently offline for ~5 mins — character diffs merge without data loss!',
          '#bfdbfe',
          270,
          140
        );
        const id3 = store.createElement(
          'rectangle',
          -260,
          100,
          '⚡ Automated Workflow Node',
          '#bbf7d0',
          260,
          110,
          undefined,
          undefined,
          {
            workflowNode: { nodeType: 'trigger', label: 'Start Trigger' }
          }
        );
        const id4 = store.createElement(
          'circle',
          140,
          90,
          'Outcome State',
          '#fbcfe8',
          140,
          140
        );
        store.createElement('connector', 0, 0, 'data link', '#60a5fa', 0, 0, id1, id3, {
          connectorType: 'elbow'
        });
        store.createElement('connector', 0, 0, 'dispatch', '#ec4899', 0, 0, id2, id4, {
          connectorType: 'curved'
        });
      }

      // Automatically frame & fit the entire process cleanly on screen at 100% zoom!
      setTimeout(() => {
        engine.fitToContent();
      }, 150);
    });
  }

  private updateBrandBadge(isSynced: boolean): void {
    const badge = document.getElementById('brandStatusBadge');
    if (badge) {
      badge.textContent = isSynced ? 'IndexedDB Persistent' : 'Syncing Storage...';
      badge.className = isSynced ? 'badge-offline-first synced' : 'badge-offline-first pending';
    }
  }

  private handleAddElement(store: CRDTStore, engine: CanvasEngine, type: ElementType, color: string): void {
    const cam = engine.getCamera();
    const offset = (this.spawnCounter++ % 5) * 24;
    const x = cam.x - 110 + offset;
    const y = cam.y - 70 + offset;
    const defaultText =
      type === 'sticky'
        ? 'Note text...'
        : type === 'circle'
        ? 'Circle'
        : type === 'text'
        ? 'Heading text'
        : type === 'frame'
        ? 'Slide Frame'
        : 'Box';
    const id = store.createElement(
      type,
      x,
      y,
      defaultText,
      color,
      type === 'circle' ? 140 : type === 'frame' ? 480 : 220,
      type === 'circle' ? 140 : type === 'frame' ? 320 : 120
    );
    engine.setSelectedId(id);
    engine.setTool('select');
    this.primaryApp.toolbar.setTool('select');
  }

  private openTextEditor(app: AppInstance, id: string): void {
    const el = app.store.getAllElements().get(id);
    if (!el) return;

    app.activeEditingId = id;
    const overlay = app.textEditorOverlay;
    overlay.value = el.text;
    overlay.style.display = 'block';

    this.updateEditorPosition(app);

    overlay.focus();
    overlay.select();

    overlay.oninput = () => {
      if (app.activeEditingId === id) {
        app.store.updateElementTextDiff(id, overlay.value);
      }
    };

    const commit = () => {
      if (app.activeEditingId === id) {
        app.store.updateElementTextDiff(id, overlay.value);
        this.closeTextEditor(app);
      }
    };

    overlay.onblur = commit;
    overlay.onkeydown = (e) => {
      if (e.key === 'Escape') {
        this.closeTextEditor(app);
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        commit();
      }
    };
  }

  private updateEditorPosition(app: AppInstance): void {
    if (!app.activeEditingId) return;
    const el = app.store.getAllElements().get(app.activeEditingId);
    if (!el) return;

    const s = app.engine.worldToScreen(el.x, el.y);
    const cam = app.engine.getCamera();
    const overlay = app.textEditorOverlay;

    const pad = Math.max(8, 14 * cam.zoom);
    overlay.style.left = `${s.x + pad}px`;
    overlay.style.top = `${s.y + pad}px`;
    overlay.style.width = `${Math.max(80, (el.width - 28) * cam.zoom)}px`;
    overlay.style.height = `${Math.max(40, (el.height - 38) * cam.zoom)}px`;
    overlay.style.fontSize = `${Math.max(11, 14 * cam.zoom)}px`;
  }

  private closeTextEditor(app: AppInstance): void {
    app.activeEditingId = null;
    app.textEditorOverlay.style.display = 'none';
    app.textEditorOverlay.oninput = null;
    app.textEditorOverlay.onblur = null;
    app.textEditorOverlay.onkeydown = null;
  }

  private toggleDualMode(): void {
    this.isDualMode = !this.isDualMode;
    const splitWorkspace = document.getElementById('splitWorkspace')!;
    const secondaryPanel = document.getElementById('secondaryClientPanel')!;

    if (this.isDualMode) {
      splitWorkspace.classList.add('dual-mode');
      secondaryPanel.style.display = 'flex';
      this.primaryApp.toolbar.setDualMode(true);

      if (!this.secondaryApp) {
        this.initSecondaryClient();
      } else {
        setTimeout(() => {
          this.primaryApp.engine.resizeCanvas();
          this.secondaryApp?.engine.resizeCanvas();
        }, 80);
      }
    } else {
      splitWorkspace.classList.remove('dual-mode');
      secondaryPanel.style.display = 'none';
      this.primaryApp.toolbar.setDualMode(false);
      this.activeClient = 'primary';
      setTimeout(() => {
        this.primaryApp.engine.resizeCanvas();
      }, 80);
    }
  }

  private initSecondaryClient(): void {
    const secContainer = document.getElementById('secondaryCanvasContainer')!;
    const secHudContainer = document.getElementById('secondaryHudContainer')!;
    const secOverlay = document.getElementById('secondaryTextEditorOverlay') as HTMLTextAreaElement;
    const secondaryPanel = document.getElementById('secondaryClientPanel');

    secondaryPanel?.addEventListener('pointerenter', () => { this.activeClient = 'secondary'; });
    secondaryPanel?.addEventListener('pointerdown', () => { this.activeClient = 'secondary'; });

    const store = new CRDTStore({
      roomName: this.primaryApp.store.roomName,
      userName: 'Bob (Client B)',
      userColor: '#ec4899',
      enableWebrtc: false
    });

    const engine = new CanvasEngine({
      onElementMoved: (id, x, y) => store.updateElementPosition(id, x, y),
      onElementsMoved: (ids, dx, dy) => store.updateElementsPositionDelta(ids, dx, dy),
      onElementResized: (id, x, y, width, height) => store.updateElement(id, { x, y, width, height }),
      onElementRotated: (id, rotation) => store.updateElement(id, { rotation }),
      onDragStart: () => store.stopCapturing(),
      onDragEnd: () => store.stopCapturing(),
      onRequestEdit: (id) => this.openTextEditor(this.secondaryApp!, id),
      onResolveConflict: (id, keepOther) => {
        store.resolveConflict(id, keepOther);
        this.showToast(keepOther ? 'Restored local alternative value' : 'Kept merged value', 'info');
      },
      onStatsUpdate: (stats) => this.secondaryApp?.hud.setStats(stats),
      onCursorMove: (x, y, sel) => {
        store.updateCursor(x, y, sel);
        if (this.isDualMode && this.primaryApp) {
          const peers = new Map<number, UserPresence>();
          peers.set(1002, {
            name: 'Bob (Client B)',
            color: '#ec4899',
            cursor: { x: Math.round(x), y: Math.round(y) },
            selectedIds: sel
          });
          this.primaryApp.engine.setPeers(peers);
        }
      },
      onCreateConnector: (fromId, toId) => {
        store.createElement('connector', 0, 0, '', '#ec4899', 0, 0, fromId, toId);
        engine.setTool('select');
      },
      onSelectionChange: (selectedIds) => {
        store.updateCursor(
          store.wsProvider?.awareness.getLocalState()?.user?.cursor?.x || 0,
          store.wsProvider?.awareness.getLocalState()?.user?.cursor?.y || 0,
          selectedIds
        );
      }
    });

    const hud = new TelemetryHUD(secHudContainer, {
      onToggleConnection: () => store.toggleConnection(),
      onToggleCulling: (enabled) => engine.setCullingEnabled(enabled)
    });

    this.secondaryApp = {
      store,
      engine,
      toolbar: this.primaryApp.toolbar,
      hud,
      container: secContainer,
      textEditorOverlay: secOverlay,
      activeEditingId: null
    };

    engine.init(secContainer);
    engine.setLocalUser('Bob (Client B)', '#ec4899');

    store.onElementsChange((elements) => {
      engine.setElements(elements);
      if (this.secondaryApp?.activeEditingId && !elements.has(this.secondaryApp.activeEditingId)) {
        this.closeTextEditor(this.secondaryApp);
      }
    });

    store.onStatusChange((status) => {
      hud.setConnectionStatus(status);
    });

    store.onAwarenessChange((peers) => {
      engine.setPeers(peers);
    });

    engine.onCameraChange(() => {
      if (this.secondaryApp) {
        this.updateEditorPosition(this.secondaryApp);
      }
    });

    // Auto-frame Bob's canvas once elements are synced
    setTimeout(() => {
      engine.fitToContent();
    }, 180);

    // Bind Bob's toolbar action buttons
    document.getElementById('secBtnAddNote')?.addEventListener('click', () => {
      this.handleAddElement(store, engine, 'sticky', '#fbcfe8');
    });
    document.getElementById('secBtnAddBox')?.addEventListener('click', () => {
      this.handleAddElement(store, engine, 'rectangle', '#f472b6');
    });
    document.getElementById('secBtnAddCircle')?.addEventListener('click', () => {
      this.handleAddElement(store, engine, 'circle', '#ec4899');
    });
    document.getElementById('secBtnAddText')?.addEventListener('click', () => {
      this.handleAddElement(store, engine, 'text', '#ffffff');
    });
    document.getElementById('secBtnConnect')?.addEventListener('click', () => {
      engine.setTool('connector');
      this.showToast('Bob: Click an element then another to connect', 'info');
    });
    document.getElementById('secBtnDelete')?.addEventListener('click', () => {
      const selIds = engine.getSelectedIds();
      if (selIds.length > 0) {
        store.deleteElements(selIds);
        engine.setSelectedIds([]);
      }
    });
    document.getElementById('secBtnUndo')?.addEventListener('click', () => store.undo());
    document.getElementById('secBtnRedo')?.addEventListener('click', () => store.redo());
    document.getElementById('secBtnFit')?.addEventListener('click', () => {
      engine.fitToContent();
      this.showToast("Framed Bob's view to content", 'info');
    });
  }

  private showToast(message: string, type: 'info' | 'success' | 'danger' = 'info'): void {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 2800);
  }

  private getActiveApp(): AppInstance {
    if (this.isDualMode && this.activeClient === 'secondary' && this.secondaryApp) {
      return this.secondaryApp;
    }
    return this.primaryApp;
  }

  private setupGlobalShortcuts(): void {
    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      const app = this.getActiveApp();
      const isBob = app === this.secondaryApp;
      const key = e.key.toLowerCase();

      // Undo / Redo
      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) app.store.redo();
        else app.store.undo();
        return;
      } else if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault();
        app.store.redo();
        return;
      }

      // Duplicate (Ctrl+D)
      if ((e.ctrlKey || e.metaKey) && key === 'd') {
        e.preventDefault();
        const selIds = app.engine.getSelectedIds();
        if (selIds.length > 0) {
          const dup = app.store.duplicateElements(selIds);
          app.engine.setSelectedIds(dup);
          this.showToast(`Duplicated ${dup.length} element(s)`, 'success');
        }
        return;
      }

      // Select All (Ctrl+A)
      if ((e.ctrlKey || e.metaKey) && key === 'a') {
        e.preventDefault();
        app.engine.selectAll();
        return;
      }

      // Group (Ctrl+G)
      if ((e.ctrlKey || e.metaKey) && key === 'g') {
        e.preventDefault();
        const selIds = app.engine.getSelectedIds();
        if (e.shiftKey) {
          // Ungroup
          const selId = app.engine.getSelectedId();
          if (selId) {
            const el = app.store.getAllElements().get(selId);
            if (el?.groupId) {
              app.store.ungroupElements(el.groupId);
              this.showToast('Ungrouped elements', 'info');
            }
          }
        } else if (selIds.length > 1) {
          app.store.groupElements(selIds);
          this.showToast(`Grouped ${selIds.length} elements`, 'success');
        }
        return;
      }

      // Delete selected
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const selIds = app.engine.getSelectedIds();
        if (selIds.length > 0) {
          e.preventDefault();
          app.store.deleteElements(selIds);
          app.engine.setSelectedIds([]);
        }
        return;
      }

      // Escape -> Deselect & return to select tool
      if (e.key === 'Escape') {
        e.preventDefault();
        app.engine.setSelectedId(null);
        app.engine.setTool('select');
        if (!isBob) this.primaryApp.toolbar.setTool('select');
        return;
      }

      // '0' or Shift+1 -> Fit whole process to screen
      if (key === '0' || (e.shiftKey && (key === '1' || e.key === '!'))) {
        e.preventDefault();
        app.engine.fitToContent();
        this.showToast(`Framed ${isBob ? "Bob's" : "whole"} process to screen`, 'info');
        return;
      }

      // Single-key Tool Shortcuts
      if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        if (key === 'v') {
          app.engine.setTool('select');
          if (!isBob) this.primaryApp.toolbar.setTool('select');
        } else if (key === 'n') {
          app.engine.setTool('sticky');
          if (!isBob) this.primaryApp.toolbar.setTool('sticky');
          this.handleAddElement(app.store, app.engine, 'sticky', isBob ? '#fbcfe8' : '#fef08a');
        } else if (key === 'r') {
          app.engine.setTool('rectangle');
          if (!isBob) this.primaryApp.toolbar.setTool('rectangle');
          this.handleAddElement(app.store, app.engine, 'rectangle', isBob ? '#f472b6' : '#bbf7d0');
        } else if (key === 'c') {
          app.engine.setTool('circle');
          if (!isBob) this.primaryApp.toolbar.setTool('circle');
          this.handleAddElement(app.store, app.engine, 'circle', isBob ? '#ec4899' : '#fbcfe8');
        } else if (key === 't') {
          app.engine.setTool('text');
          if (!isBob) this.primaryApp.toolbar.setTool('text');
          this.handleAddElement(app.store, app.engine, 'text', '#ffffff');
        } else if (key === 'l') {
          app.engine.setTool('connector');
          if (!isBob) this.primaryApp.toolbar.setTool('connector');
        } else if (key === 'f') {
          app.engine.setTool('frame');
          if (!isBob) this.primaryApp.toolbar.setTool('frame');
          this.handleAddElement(app.store, app.engine, 'frame', '#334155');
        } else if (key === 'h') {
          app.engine.setTool('pan');
          if (!isBob) this.primaryApp.toolbar.setTool('pan');
        }
      }
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new CollaborativeCanvasApp();
});
