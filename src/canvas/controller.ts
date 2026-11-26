import { Application } from 'pixi.js';
import { SpatialGrid } from './spatialIndex';
import type {
  CanvasController,
  CanvasElement,
  UserPresence,
  ConnectorType,
  ConnectorStyle,
  ConnectionPoint
} from '../types/canvas';

export interface CanvasCallbacks {
  onElementMoved?: (id: string, x: number, y: number) => void;
  onElementsMoved?: (ids: string[], dx: number, dy: number) => void;
  onElementResized?: (id: string, x: number, y: number, width: number, height: number) => void;
  onElementRotated?: (id: string, rotation: number) => void;
  onElementSelected?: (id: string | null) => void;
  onSelectionChange?: (selectedIds: string[]) => void;
  onRequestEdit?: (id: string) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onStatsUpdate?: (stats: { total: number; visible: number; culled: number }) => void;
  onResolveConflict?: (id: string, keepOther: boolean) => void;
  onCursorMove?: (x: number, y: number, selectedIds: string[]) => void;
  onCreateConnector?: (fromId: string, toId: string) => void;
}

type ResizeHandleType = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rot';

interface SmartGuide {
  type: 'x' | 'y';
  pos: number;
  start: number;
  end: number;
}

export class CanvasEngine implements CanvasController {
  private container: HTMLElement | null = null;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private pixiApp: Application | null = null;
  private elements = new Map<string, CanvasElement>();
  private remotePeers = new Map<number, UserPresence>();
  private localUser: { name: string; color: string; cursor: { x: number; y: number } | null } = {
    name: 'Alice (Client A)',
    color: '#3b82f6',
    cursor: null
  };

  // Element sorting & category cache for rock-solid 60+ FPS stability
  private cachedShapes: CanvasElement[] = [];
  private cachedConnectors: CanvasElement[] = [];
  private cachedFrames: CanvasElement[] = [];
  private elementsDirty: boolean = true;
  private lastStats = { total: -1, visible: -1, culled: -1 };

  // Camera state
  private camera = { x: 0, y: 0, zoom: 1.0 };
  private cullingEnabled: boolean = true;
  private showMinimap: boolean = true;
  private snapToGridEnabled: boolean = false;
  private gridStep: number = 20;

  // Selection & Multi-select State
  private selectedIds: Set<string> = new Set();
  private connectingFromId: string | null = null;

  // Interaction State
  private isPanning: boolean = false;
  private panStart = { x: 0, y: 0 };
  private cameraStart = { x: 0, y: 0 };

  private isDragging: boolean = false;
  private draggingId: string | null = null;
  private dragStartWorld = { x: 0, y: 0 };
  private dragElementStartPositions = new Map<string, { x: number; y: number }>();
  private lastDragCommitTime: number = 0;
  private isMinimapDragging: boolean = false;

  // Marquee Selection Box
  private isMarqueeActive: boolean = false;
  private marqueeStart = { x: 0, y: 0 };
  private marqueeEnd = { x: 0, y: 0 };

  // Resize & Rotation Gizmo State
  private activeHandle: ResizeHandleType | null = null;
  private resizeStartBox = { x: 0, y: 0, width: 0, height: 0, rotation: 0 };
  private resizeStartPointer = { x: 0, y: 0 };

  // Smart Alignment Guides
  private activeGuides: SmartGuide[] = [];

  // Spatial Indexing for 10,000+ elements
  private spatialGrid = new SpatialGrid<CanvasElement>(320);

  // Image cache
  private imageCache = new Map<string, HTMLImageElement>();

  private currentTool:
    | 'select'
    | 'sticky'
    | 'rectangle'
    | 'circle'
    | 'text'
    | 'connector'
    | 'pan'
    | 'frame'
    | 'image' = 'select';

  private callbacks: CanvasCallbacks = {};
  private animationFrameId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private cameraListeners = new Set<() => void>();
  private pulsePhase = 0;

  constructor(callbacks: CanvasCallbacks = {}) {
    this.callbacks = callbacks;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'canvas-viewport';
    this.canvas.style.display = 'block';
    this.canvas.style.width = '100%';
    this.canvas.style.height = '100%';
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
  }

  public async init(container: HTMLElement): Promise<void> {
    this.container = container;
    container.innerHTML = '';
    container.appendChild(this.canvas);

    try {
      this.pixiApp = new Application();
      await this.pixiApp.init({
        width: container.clientWidth || 800,
        height: container.clientHeight || 600,
        backgroundColor: 0x0a0f1d,
        autoDensity: true,
        resolution: window.devicePixelRatio || 1
      });
    } catch (e) {
      console.warn('PixiJS v8 hardware acceleration fallback to high-speed 2D canvas pipeline:', e);
    }

    this.resizeCanvas();
    this.setupEventListeners();

    this.resizeObserver = new ResizeObserver(() => this.resizeCanvas());
    this.resizeObserver.observe(container);

    this.startRenderLoop();
  }

  public setTool(
    tool: 'select' | 'sticky' | 'rectangle' | 'circle' | 'text' | 'connector' | 'pan' | 'frame' | 'image'
  ): void {
    this.currentTool = tool;
    this.canvas.style.cursor = tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair';
  }

  public setElements(newElements: Map<string, CanvasElement>): void {
    this.elements = new Map(newElements);
    this.elementsDirty = true;
    this.spatialGrid.clear();
    for (const el of this.elements.values()) {
      if (!el.deleted && el.type !== 'connector' && !el.hidden) {
        this.spatialGrid.insert(el);
      }
    }
    // Prune deleted items from selection
    let selectionChanged = false;
    for (const id of this.selectedIds) {
      const el = this.elements.get(id);
      if (!el || el.deleted) {
        this.selectedIds.delete(id);
        selectionChanged = true;
      }
    }
    if (selectionChanged) {
      this.callbacks.onSelectionChange?.(Array.from(this.selectedIds));
    }
  }

  public upsertElement(el: CanvasElement): void {
    if (this.isDragging && this.selectedIds.has(el.id)) {
      const current = this.elements.get(el.id);
      if (current) {
        el.x = current.x;
        el.y = current.y;
      }
    }
    this.elements.set(el.id, el);
    this.elementsDirty = true;
    if (!el.deleted && el.type !== 'connector' && !el.hidden) {
      this.spatialGrid.update(el);
    } else {
      this.spatialGrid.remove(el.id);
    }
  }

  public removeElement(id: string): void {
    this.elements.delete(id);
    this.elementsDirty = true;
    this.spatialGrid.remove(id);
    if (this.selectedIds.has(id)) {
      this.selectedIds.delete(id);
      this.callbacks.onSelectionChange?.(Array.from(this.selectedIds));
      this.callbacks.onElementSelected?.(this.getSelectedId());
    }
  }

  public setPeers(peers: Map<number, UserPresence>): void {
    this.remotePeers = peers;
  }

  public setLocalUser(name: string, color: string): void {
    this.localUser.name = name;
    this.localUser.color = color;
  }

  public setCullingEnabled(enabled: boolean): void {
    this.cullingEnabled = enabled;
  }

  public isCullingEnabled(): boolean {
    return this.cullingEnabled;
  }

  public toggleSnapToGrid(): boolean {
    this.snapToGridEnabled = !this.snapToGridEnabled;
    return this.snapToGridEnabled;
  }

  public isSnapToGridEnabled(): boolean {
    return this.snapToGridEnabled;
  }

  public toggleMinimap(): boolean {
    this.showMinimap = !this.showMinimap;
    return this.showMinimap;
  }

  // Multi-Selection APIs
  public getSelectedId(): string | null {
    if (this.selectedIds.size === 0) return null;
    return Array.from(this.selectedIds)[0];
  }

  public getSelectedIds(): string[] {
    return Array.from(this.selectedIds);
  }

  public setSelectedId(id: string | null): void {
    if (!id) {
      this.selectedIds.clear();
    } else {
      this.selectedIds.clear();
      this.selectedIds.add(id);
    }
    this.callbacks.onElementSelected?.(id);
    this.callbacks.onSelectionChange?.(Array.from(this.selectedIds));
  }

  public setSelectedIds(ids: string[]): void {
    this.selectedIds = new Set(ids);
    this.callbacks.onElementSelected?.(ids.length > 0 ? ids[0] : null);
    this.callbacks.onSelectionChange?.(ids);
  }

  public selectAll(): void {
    const all = Array.from(this.elements.values())
      .filter((e) => !e.deleted && e.type !== 'connector')
      .map((e) => e.id);
    this.setSelectedIds(all);
  }

  public deselectAll(): void {
    this.setSelectedIds([]);
  }

  public setCamera(x: number, y: number, zoom: number): void {
    this.camera.x = x;
    this.camera.y = y;
    this.camera.zoom = Math.max(0.15, Math.min(3.0, zoom));
    this.cameraListeners.forEach((cb) => cb());
  }

  public getCamera(): { x: number; y: number; zoom: number } {
    return { ...this.camera };
  }

  public worldToScreen(wx: number, wy: number): { x: number; y: number } {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width / dpr;
    const h = this.canvas.height / dpr;
    return {
      x: (wx - this.camera.x) * this.camera.zoom + w / 2,
      y: (wy - this.camera.y) * this.camera.zoom + h / 2
    };
  }

  public screenToWorld(sx: number, sy: number): { x: number; y: number } {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width / dpr;
    const h = this.canvas.height / dpr;
    return {
      x: (sx - w / 2) / this.camera.zoom + this.camera.x,
      y: (sy - h / 2) / this.camera.zoom + this.camera.y
    };
  }

  public fitToContent(targetIds?: string[]): void {
    let active = Array.from(this.elements.values()).filter((e) => !e.deleted && e.type !== 'connector');
    if (targetIds && targetIds.length > 0) {
      const targetSet = new Set(targetIds);
      active = active.filter((e) => targetSet.has(e.id));
    }
    if (active.length === 0) {
      this.setCamera(0, 0, 1.0);
      return;
    }

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const el of active) {
      minX = Math.min(minX, el.x);
      minY = Math.min(minY, el.y);
      maxX = Math.max(maxX, el.x + el.width);
      maxY = Math.max(maxY, el.y + el.height);
    }

    const padding = 120;
    const boundsW = maxX - minX + padding * 2;
    const boundsH = maxY - minY + padding * 2;
    const dpr = window.devicePixelRatio || 1;
    const viewW = this.canvas.width / dpr;
    const viewH = this.canvas.height / dpr;

    const fitZoom = Math.max(0.15, Math.min(1.8, Math.min(viewW / boundsW, viewH / boundsH)));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    this.setCamera(centerX, centerY, fitZoom);
  }

  public async exportToPNG(): Promise<string> {
    return this.canvas.toDataURL('image/png');
  }

  public onCameraChange(cb: () => void): () => void {
    this.cameraListeners.add(cb);
    return () => this.cameraListeners.delete(cb);
  }

  public onRequestEdit(cb: (id: string) => void): () => void {
    this.callbacks.onRequestEdit = cb;
    return () => {
      this.callbacks.onRequestEdit = undefined;
    };
  }

  private startRenderLoop(): void {
    const render = () => {
      this.pulsePhase += 0.08;
      this.draw();
      this.animationFrameId = requestAnimationFrame(render);
    };
    this.animationFrameId = requestAnimationFrame(render);
  }

  private draw(): void {
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.width / dpr;
    const h = this.canvas.height / dpr;

    this.ctx.save();
    this.ctx.scale(dpr, dpr);

    // Canvas Background
    this.ctx.fillStyle = '#0a0f1d';
    this.ctx.fillRect(0, 0, w, h);
    this.drawDotGrid(w, h);

    // Visible bounds for Frustum Culling
    const margin = 160;
    const viewLeft = this.camera.x - w / 2 / this.camera.zoom - margin;
    const viewRight = this.camera.x + w / 2 / this.camera.zoom + margin;
    const viewTop = this.camera.y - h / 2 / this.camera.zoom - margin;
    const viewBottom = this.camera.y + h / 2 / this.camera.zoom + margin;

    let visibleCount = 0;
    let culledCount = 0;

    if (this.elementsDirty) {
      this.cachedConnectors = [];
      this.cachedFrames = [];
      this.cachedShapes = [];
      const sortedElements = Array.from(this.elements.values())
        .filter((e) => !e.deleted && !e.hidden)
        .sort((a, b) => a.zIndex - b.zIndex);

      for (const el of sortedElements) {
        if (el.type === 'connector') this.cachedConnectors.push(el);
        else if (el.type === 'frame') this.cachedFrames.push(el);
        else this.cachedShapes.push(el);
      }
      this.elementsDirty = false;
    }

    // 1. Draw Presentation Frames in background
    for (const frame of this.cachedFrames) {
      this.drawFrame(frame);
    }

    // 2. Draw Connectors
    for (const conn of this.cachedConnectors) {
      this.drawConnector(conn);
    }

    // 3. Render Nodes with Viewport Frustum Culling (Spatial Grid Accelerated)
    const visibleShapes = this.cullingEnabled
      ? this.spatialGrid.query({ minX: viewLeft, minY: viewTop, maxX: viewRight, maxY: viewBottom })
      : this.cachedShapes;

    visibleCount = visibleShapes.length;
    culledCount = Math.max(0, this.cachedShapes.length - visibleCount);

    visibleShapes.sort((a, b) => a.zIndex - b.zIndex);
    for (const el of visibleShapes) {
      this.drawElement(el);
    }

    // 4. Draw Transform Bounding Box & Handles for Selected Elements
    this.drawSelectionGizmo();

    // 5. Draw Marquee Selection Rectangle
    if (this.isMarqueeActive) {
      this.drawMarqueeBox();
    }

    // 6. Draw Smart Alignment Guidelines
    this.drawSmartGuides();

    // 7. Telemetry Stats (emitted only when counts change to avoid DOM thrashing)
    const curTotal = this.cachedShapes.length + this.cachedConnectors.length + this.cachedFrames.length;
    const curVis = visibleCount + this.cachedConnectors.length + this.cachedFrames.length;
    if (
      this.lastStats.total !== curTotal ||
      this.lastStats.visible !== curVis ||
      this.lastStats.culled !== culledCount
    ) {
      this.lastStats = { total: curTotal, visible: curVis, culled: culledCount };
      this.callbacks.onStatsUpdate?.(this.lastStats);
    }

    // 8. Live Multiplayer Cursors (Remote peers & Local user)
    this.drawCursors();

    // 9. Minimap Radar
    if (this.showMinimap) {
      this.drawMinimap(w, h, this.cachedShapes);
    }

    this.ctx.restore();
  }

  private drawDotGrid(width: number, height: number): void {
    const zoom = this.camera.zoom;
    const step = 32 * zoom;
    if (step < 8) return;

    const start = this.worldToScreen(0, 0);
    const offsetX = ((start.x % step) + step) % step;
    const offsetY = ((start.y % step) + step) % step;

    this.ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
    for (let x = offsetX; x < width; x += step) {
      for (let y = offsetY; y < height; y += step) {
        this.ctx.beginPath();
        this.ctx.arc(x, y, Math.max(1, 1.2 * zoom), 0, Math.PI * 2);
        this.ctx.fill();
      }
    }
  }

  private drawFrame(el: CanvasElement): void {
    const s = this.worldToScreen(el.x, el.y);
    const sw = el.width * this.camera.zoom;
    const sh = el.height * this.camera.zoom;
    const isSelected = this.selectedIds.has(el.id);

    this.ctx.save();
    this.ctx.fillStyle = 'rgba(30, 41, 59, 0.25)';
    this.ctx.fillRect(s.x, s.y, sw, sh);

    this.ctx.strokeStyle = isSelected ? '#3b82f6' : 'rgba(148, 163, 184, 0.4)';
    this.ctx.lineWidth = isSelected ? 2 : 1.5;
    this.ctx.setLineDash([8, 6]);
    this.ctx.strokeRect(s.x, s.y, sw, sh);
    this.ctx.setLineDash([]);

    // Frame Header Tag
    const tagH = Math.max(18, 22 * this.camera.zoom);
    const tagTitle = el.text || 'Presentation Frame';
    this.ctx.font = `600 ${Math.max(10, 11 * this.camera.zoom)}px system-ui, sans-serif`;
    const tagW = this.ctx.measureText(tagTitle).width + 16;

    this.ctx.fillStyle = isSelected ? '#3b82f6' : '#334155';
    this.ctx.beginPath();
    this.ctx.roundRect(s.x, s.y - tagH, tagW, tagH, [4, 4, 0, 0]);
    this.ctx.fill();

    this.ctx.fillStyle = '#ffffff';
    this.ctx.textBaseline = 'middle';
    this.ctx.fillText(tagTitle, s.x + 8, s.y - tagH / 2);

    this.ctx.restore();
  }

  private drawElement(el: CanvasElement): void {
    const s = this.worldToScreen(el.x, el.y);
    const sw = el.width * this.camera.zoom;
    const sh = el.height * this.camera.zoom;
    const isSelected = this.selectedIds.has(el.id);
    const isFlashed = el.flashUntil && el.flashUntil > Date.now();
    const opacity = el.opacity !== undefined ? el.opacity : 1.0;

    this.ctx.save();
    this.ctx.globalAlpha = opacity;

    // Apply rotation around element center if configured
    if (el.rotation) {
      const cx = s.x + sw / 2;
      const cy = s.y + sh / 2;
      this.ctx.translate(cx, cy);
      this.ctx.rotate((el.rotation * Math.PI) / 180);
      this.ctx.translate(-cx, -cy);
    }

    this.ctx.shadowColor = isFlashed ? '#10b981' : 'rgba(0, 0, 0, 0.35)';
    this.ctx.shadowBlur = isFlashed ? 20 : isSelected ? 14 : 8;
    this.ctx.shadowOffsetY = isSelected ? 5 : 3;

    // Border configuration
    const strokeWidth = el.borderWidth ? el.borderWidth * this.camera.zoom : isSelected ? 2.5 : 1;
    const strokeColor = isFlashed ? '#10b981' : isSelected ? '#3b82f6' : el.borderColor || 'rgba(0,0,0,0.18)';
    if (el.borderStyle === 'dashed') {
      this.ctx.setLineDash([6, 4]);
    }

    if (el.type === 'circle') {
      const radius = sw / 2;
      this.ctx.beginPath();
      this.ctx.arc(s.x + radius, s.y + radius, radius, 0, Math.PI * 2);
      this.ctx.fillStyle = el.color;
      this.ctx.fill();
      this.ctx.lineWidth = strokeWidth;
      this.ctx.strokeStyle = strokeColor;
      this.ctx.stroke();

      this.drawElementText(el.text, s.x + 8, s.y + radius - 10, sw - 16, sh, el);
    } else if (el.type === 'image' && el.imageUrl) {
      // Image Element
      let img = this.imageCache.get(el.imageUrl);
      if (!img) {
        img = new Image();
        img.src = el.imageUrl;
        this.imageCache.set(el.imageUrl, img);
      }
      this.ctx.beginPath();
      this.ctx.roundRect(s.x, s.y, sw, sh, 6);
      this.ctx.clip();
      if (img.complete && img.naturalWidth > 0) {
        this.ctx.drawImage(img, s.x, s.y, sw, sh);
      } else {
        this.ctx.fillStyle = '#1e293b';
        this.ctx.fillRect(s.x, s.y, sw, sh);
        this.ctx.fillStyle = '#94a3b8';
        this.ctx.font = '12px system-ui, sans-serif';
        this.ctx.fillText('Loading image...', s.x + 12, s.y + 24);
      }
      this.ctx.lineWidth = strokeWidth;
      this.ctx.strokeStyle = strokeColor;
      this.ctx.stroke();
    } else if (el.type === 'text') {
      // Plain text block
      this.ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
      this.ctx.fillRect(s.x, s.y, sw, sh);
      this.drawElementText(el.text, s.x + 4, s.y + 4, sw - 8, sh - 8, el);
    } else {
      // Rounded Sticky Note / Rectangle
      const radius = 8;
      this.ctx.beginPath();
      this.ctx.roundRect(s.x, s.y, sw, sh, radius);
      this.ctx.fillStyle = el.color;
      this.ctx.fill();

      this.ctx.lineWidth = strokeWidth;
      this.ctx.strokeStyle = strokeColor;
      this.ctx.stroke();

      // Body Text
      const textPadding = Math.max(8, 14 * this.camera.zoom);
      this.drawElementText(el.text, s.x + textPadding, s.y + textPadding, sw - textPadding * 2, sh - textPadding * 2, el);
    }

    this.ctx.setLineDash([]);

    // Badges: Task pill, Comments count, Reactions, Lock indicator
    this.drawElementBadges(el, s.x, s.y, sw, sh);

    // Conflict Badge if scalar collision
    if (el.conflict) {
      this.drawConflictBadge(el, s.x, s.y, sw);
    }

    this.ctx.restore();
  }

  private drawElementBadges(el: CanvasElement, sx: number, sy: number, sw: number, sh: number): void {
    const zoom = this.camera.zoom;

    // 1. Lock indicator
    if (el.locked) {
      this.ctx.fillStyle = 'rgba(15, 23, 42, 0.7)';
      this.ctx.beginPath();
      this.ctx.roundRect(sx + sw - 24, sy + 6, 18, 18, 4);
      this.ctx.fill();
      this.ctx.fillStyle = '#f8fafc';
      this.ctx.font = '11px system-ui';
      this.ctx.fillText('🔒', sx + sw - 22, sy + 18);
    }

    // 2. Task Status Pill
    if (el.task) {
      const taskH = Math.max(16, 18 * zoom);
      const statusColors: Record<string, string> = {
        backlog: '#64748b',
        todo: '#3b82f6',
        in_progress: '#f59e0b',
        review: '#8b5cf6',
        completed: '#10b981'
      };
      const bg = statusColors[el.task.status] || '#3b82f6';
      const label = `${el.task.status.toUpperCase()} • ${el.task.priority}`;

      this.ctx.font = `bold ${Math.max(8, 9 * zoom)}px system-ui`;
      const pillW = this.ctx.measureText(label).width + 12;

      this.ctx.fillStyle = bg;
      this.ctx.beginPath();
      this.ctx.roundRect(sx + 6, sy + 6, pillW, taskH, 4);
      this.ctx.fill();

      this.ctx.fillStyle = '#ffffff';
      this.ctx.textBaseline = 'middle';
      this.ctx.fillText(label, sx + 12, sy + 6 + taskH / 2);
    }

    // 3. Comments Badge
    if (el.comments && el.comments.length > 0) {
      const count = el.comments.length;
      this.ctx.fillStyle = '#2563eb';
      this.ctx.beginPath();
      this.ctx.roundRect(sx + sw - 26, sy - 10, 22, 16, 8);
      this.ctx.fill();
      this.ctx.fillStyle = '#ffffff';
      this.ctx.font = 'bold 9px system-ui';
      this.ctx.textBaseline = 'middle';
      this.ctx.fillText(`💬${count}`, sx + sw - 24, sy - 2);
    }

    // 4. Reactions strip at bottom
    if (el.reactions && Object.keys(el.reactions).length > 0) {
      let offsetRx = sx + 6;
      const rY = sy + sh - Math.max(18, 20 * zoom);
      Object.entries(el.reactions).forEach(([emoji, users]) => {
        if (users.length === 0) return;
        const text = `${emoji} ${users.length}`;
        this.ctx.font = '10px system-ui';
        const rw = this.ctx.measureText(text).width + 8;
        this.ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
        this.ctx.beginPath();
        this.ctx.roundRect(offsetRx, rY, rw, 16, 8);
        this.ctx.fill();
        this.ctx.fillStyle = '#0f172a';
        this.ctx.fillText(text, offsetRx + 4, rY + 12);
        offsetRx += rw + 4;
      });
    }
  }

  private drawConflictBadge(el: CanvasElement, sx: number, sy: number, sw: number): void {
    if (!el.conflict) return;

    const zoom = this.camera.zoom;
    const badgeH = Math.max(22, 26 * zoom);
    const badgeW = Math.max(210, sw);
    const badgeY = sy - badgeH - 6;

    this.ctx.save();
    this.ctx.fillStyle = '#dc2626';
    this.ctx.beginPath();
    this.ctx.roundRect(sx, badgeY, badgeW, badgeH, 6);
    this.ctx.fill();

    this.ctx.fillStyle = '#ffffff';
    this.ctx.font = `bold ${Math.max(9, 11 * zoom)}px system-ui, sans-serif`;
    this.ctx.textBaseline = 'middle';
    const msg = `Conflict: ${el.conflict.field} (${el.conflict.winning})`;
    this.ctx.fillText(msg, sx + 8, badgeY + badgeH / 2);

    const btnW = Math.max(76, 82 * zoom);
    const btnH = badgeH - 6;
    const btnX = sx + badgeW - btnW - 4;
    const btnY = badgeY + 3;

    this.ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
    this.ctx.beginPath();
    this.ctx.roundRect(btnX, btnY, btnW, btnH, 4);
    this.ctx.fill();

    this.ctx.fillStyle = '#ffffff';
    this.ctx.font = `600 ${Math.max(8, 10 * zoom)}px system-ui, sans-serif`;
    this.ctx.fillText(`Keep: ${el.conflict.losing}`, btnX + 6, btnY + btnH / 2);
    this.ctx.restore();
  }

  private drawElementText(
    text: string,
    x: number,
    y: number,
    maxWidth: number,
    maxHeight: number,
    el?: CanvasElement
  ): void {
    if (!text || maxWidth <= 10) return;
    const baseSize = el?.fontSize || 14;
    const fontSize = Math.max(10, Math.min(28, baseSize * this.camera.zoom));
    const fontFamily = el?.fontFamily || 'system-ui, -apple-system, sans-serif';
    this.ctx.font = `600 ${fontSize}px ${fontFamily}`;
    this.ctx.fillStyle = '#0f172a';
    this.ctx.textBaseline = 'top';

    const words = text.split(/\s+/);
    let line = '';
    let currentY = y;
    const lineHeight = fontSize * 1.35;

    for (let n = 0; n < words.length; n++) {
      const testLine = line + words[n] + ' ';
      const metrics = this.ctx.measureText(testLine);
      if (metrics.width > maxWidth && n > 0) {
        this.ctx.fillText(line, x, currentY);
        line = words[n] + ' ';
        currentY += lineHeight;
        if (currentY + lineHeight > y + maxHeight) {
          this.ctx.fillText('...', x, currentY);
          return;
        }
      } else {
        line = testLine;
      }
    }
    this.ctx.fillText(line, x, currentY);
  }

  // Advanced Connectors: Straight, Elbow (Orthogonal), Curved (Bézier)
  private drawConnector(conn: CanvasElement): void {
    if (!conn.fromId || !conn.toId) return;
    const fromEl = this.elements.get(conn.fromId);
    const toEl = this.elements.get(conn.toId);
    if (!fromEl || !toEl || fromEl.deleted || toEl.deleted) return;

    // Anchor points
    const fromCenter = { x: fromEl.x + fromEl.width, y: fromEl.y + fromEl.height / 2 };
    const toCenter = { x: toEl.x, y: toEl.y + toEl.height / 2 };

    const start = this.worldToScreen(fromCenter.x, fromCenter.y);
    const end = this.worldToScreen(toCenter.x, toCenter.y);

    this.ctx.save();
    this.ctx.strokeStyle = conn.color || '#60a5fa';
    this.ctx.lineWidth = Math.max(2, 2.5 * this.camera.zoom);

    if (conn.connectorStyle === 'dashed') {
      this.ctx.setLineDash([8, 6]);
    } else if (conn.connectorStyle === 'dotted') {
      this.ctx.setLineDash([3, 4]);
    }

    const type = conn.connectorType || 'straight';

    this.ctx.beginPath();
    this.ctx.moveTo(start.x, start.y);

    let midX = (start.x + end.x) / 2;
    let midY = (start.y + end.y) / 2;
    let angle = Math.atan2(end.y - start.y, end.x - start.x);

    if (type === 'elbow') {
      // Orthogonal Manhattan Waypoint Route
      this.ctx.lineTo(midX, start.y);
      this.ctx.lineTo(midX, end.y);
      this.ctx.lineTo(end.x, end.y);
      angle = Math.atan2(end.y - end.y, end.x - midX);
    } else if (type === 'curved') {
      // Smooth Bézier Curve
      const dx = Math.abs(end.x - start.x) * 0.5;
      const cp1 = { x: start.x + dx, y: start.y };
      const cp2 = { x: end.x - dx, y: end.y };
      this.ctx.bezierCurveTo(cp1.x, cp1.y, cp2.x, cp2.y, end.x, end.y);
      midX = (start.x + cp1.x + cp2.x + end.x) / 4;
      midY = (start.y + cp1.y + cp2.y + end.y) / 4;
    } else {
      // Straight Line
      this.ctx.lineTo(end.x, end.y);
    }
    this.ctx.stroke();
    this.ctx.setLineDash([]);

    // Draw End Arrowhead
    const arrowLen = Math.max(8, 12 * this.camera.zoom);
    this.ctx.fillStyle = conn.color || '#60a5fa';
    this.ctx.beginPath();
    this.ctx.moveTo(end.x, end.y);
    this.ctx.lineTo(
      end.x - arrowLen * Math.cos(angle - Math.PI / 6),
      end.y - arrowLen * Math.sin(angle - Math.PI / 6)
    );
    this.ctx.lineTo(
      end.x - arrowLen * Math.cos(angle + Math.PI / 6),
      end.y - arrowLen * Math.sin(angle + Math.PI / 6)
    );
    this.ctx.closePath();
    this.ctx.fill();

    // Connector Text Label along midpoint
    if (conn.connectorLabel) {
      this.ctx.font = '600 11px system-ui, sans-serif';
      const labelW = this.ctx.measureText(conn.connectorLabel).width + 12;
      this.ctx.fillStyle = '#1e293b';
      this.ctx.beginPath();
      this.ctx.roundRect(midX - labelW / 2, midY - 10, labelW, 20, 4);
      this.ctx.fill();
      this.ctx.strokeStyle = '#475569';
      this.ctx.stroke();

      this.ctx.fillStyle = '#f8fafc';
      this.ctx.textBaseline = 'middle';
      this.ctx.textAlign = 'center';
      this.ctx.fillText(conn.connectorLabel, midX, midY);
      this.ctx.textAlign = 'start';
    }

    this.ctx.restore();
  }

  // Draw Selection Bounding Box & 8 Resize Handles + Rotation Gizmo
  private drawSelectionGizmo(): void {
    if (this.selectedIds.size === 0) return;

    // Calculate union bounding box of selected elements
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const id of this.selectedIds) {
      const el = this.elements.get(id);
      if (el && !el.deleted) {
        minX = Math.min(minX, el.x);
        minY = Math.min(minY, el.y);
        maxX = Math.max(maxX, el.x + el.width);
        maxY = Math.max(maxY, el.y + el.height);
      }
    }
    if (!isFinite(minX)) return;

    const s = this.worldToScreen(minX, minY);
    const sw = (maxX - minX) * this.camera.zoom;
    const sh = (maxY - minY) * this.camera.zoom;

    this.ctx.save();
    this.ctx.strokeStyle = '#3b82f6';
    this.ctx.lineWidth = 1.5;
    this.ctx.strokeRect(s.x - 3, s.y - 3, sw + 6, sh + 6);

    // Handles: NW, N, NE, E, SE, S, SW, W
    const hSize = 8;
    const handles = [
      { type: 'nw', x: s.x - 3, y: s.y - 3 },
      { type: 'n', x: s.x + sw / 2, y: s.y - 3 },
      { type: 'ne', x: s.x + sw + 3, y: s.y - 3 },
      { type: 'e', x: s.x + sw + 3, y: s.y + sh / 2 },
      { type: 'se', x: s.x + sw + 3, y: s.y + sh + 3 },
      { type: 's', x: s.x + sw / 2, y: s.y + sh + 3 },
      { type: 'sw', x: s.x - 3, y: s.y + sh + 3 },
      { type: 'w', x: s.x - 3, y: s.y + sh / 2 }
    ];

    this.ctx.fillStyle = '#ffffff';
    this.ctx.strokeStyle = '#2563eb';
    this.ctx.lineWidth = 1.5;
    handles.forEach((h) => {
      this.ctx.fillRect(h.x - hSize / 2, h.y - hSize / 2, hSize, hSize);
      this.ctx.strokeRect(h.x - hSize / 2, h.y - hSize / 2, hSize, hSize);
    });

    // Rotation Handle (Circle with stem at top)
    const rotDist = 24;
    const rotX = s.x + sw / 2;
    const rotY = s.y - 3 - rotDist;

    this.ctx.beginPath();
    this.ctx.moveTo(rotX, s.y - 3);
    this.ctx.lineTo(rotX, rotY);
    this.ctx.stroke();

    this.ctx.beginPath();
    this.ctx.arc(rotX, rotY, 5, 0, Math.PI * 2);
    this.ctx.fill();
    this.ctx.stroke();

    this.ctx.restore();
  }

  // Draw Marquee Rubberband Box
  private drawMarqueeBox(): void {
    const s1 = this.worldToScreen(this.marqueeStart.x, this.marqueeStart.y);
    const s2 = this.worldToScreen(this.marqueeEnd.x, this.marqueeEnd.y);
    const x = Math.min(s1.x, s2.x);
    const y = Math.min(s1.y, s2.y);
    const w = Math.abs(s2.x - s1.x);
    const h = Math.abs(s2.y - s1.y);

    this.ctx.save();
    this.ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
    this.ctx.fillRect(x, y, w, h);
    this.ctx.strokeStyle = '#3b82f6';
    this.ctx.lineWidth = 1;
    this.ctx.setLineDash([4, 4]);
    this.ctx.strokeRect(x, y, w, h);
    this.ctx.restore();
  }

  // Smart Alignment Guides rendering
  private drawSmartGuides(): void {
    if (this.activeGuides.length === 0) return;
    this.ctx.save();
    this.ctx.strokeStyle = '#06b6d4'; // Cyan guide
    this.ctx.lineWidth = 1;
    this.ctx.setLineDash([4, 4]);

    for (const g of this.activeGuides) {
      if (g.type === 'x') {
        const s = this.worldToScreen(g.pos, g.start);
        const sEnd = this.worldToScreen(g.pos, g.end);
        this.ctx.beginPath();
        this.ctx.moveTo(s.x, s.y);
        this.ctx.lineTo(s.x, sEnd.y);
        this.ctx.stroke();
      } else {
        const s = this.worldToScreen(g.start, g.pos);
        const sEnd = this.worldToScreen(g.end, g.pos);
        this.ctx.beginPath();
        this.ctx.moveTo(s.x, s.y);
        this.ctx.lineTo(sEnd.x, s.y);
        this.ctx.stroke();
      }
    }
    this.ctx.restore();
  }

  // Reusable multi-user cursor renderer
  private drawCursor(worldX: number, worldY: number, name: string, color: string): void {
    const s = this.worldToScreen(worldX, worldY);

    this.ctx.save();
    this.ctx.fillStyle = color;
    this.ctx.beginPath();
    this.ctx.moveTo(s.x, s.y);
    this.ctx.lineTo(s.x + 14, s.y + 14);
    this.ctx.lineTo(s.x + 4, s.y + 14);
    this.ctx.lineTo(s.x, s.y + 20);
    this.ctx.closePath();
    this.ctx.fill();
    this.ctx.strokeStyle = '#ffffff';
    this.ctx.lineWidth = 1.5;
    this.ctx.stroke();

    this.ctx.font = '600 11px system-ui, sans-serif';
    const textW = this.ctx.measureText(name).width;

    this.ctx.fillStyle = color;
    this.ctx.beginPath();
    this.ctx.roundRect(s.x + 12, s.y + 16, textW + 12, 18, 4);
    this.ctx.fill();

    this.ctx.fillStyle = '#ffffff';
    this.ctx.fillText(name, s.x + 18, s.y + 29);
    this.ctx.restore();
  }

  // Live Awareness cursors (both remote peers and active local user cursor)
  private drawCursors(): void {
    // 1. Remote peers (e.g. Pink Bob for another one)
    this.remotePeers.forEach((peer) => {
      if (!peer.cursor) return;
      this.drawCursor(peer.cursor.x, peer.cursor.y, peer.name, peer.color || '#ec4899');
    });

    // 2. Local user's cursor (e.g. Blue Alice moving as user's cursor)
    if (this.localUser.cursor) {
      this.drawCursor(this.localUser.cursor.x, this.localUser.cursor.y, this.localUser.name, this.localUser.color);
    }
  }

  // Minimap Radar
  private drawMinimap(viewW: number, viewH: number, elements: CanvasElement[]): void {
    const mapW = 160;
    const mapH = 110;
    const mapX = viewW - mapW - 16;
    const mapY = viewH - mapH - 42;

    this.ctx.save();

    this.ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
    this.ctx.shadowBlur = 12;
    this.ctx.fillStyle = 'rgba(15, 23, 42, 0.94)';
    this.ctx.strokeStyle = '#334155';
    this.ctx.lineWidth = 1;
    this.ctx.beginPath();
    this.ctx.roundRect(mapX, mapY, mapW, mapH, 8);
    this.ctx.fill();
    this.ctx.stroke();
    this.ctx.shadowBlur = 0;

    this.ctx.beginPath();
    this.ctx.roundRect(mapX, mapY, mapW, mapH, 8);
    this.ctx.clip();

    const radarRange = 3000;
    const scale = mapW / radarRange;
    const cx = mapX + mapW / 2;
    const cy = mapY + mapH / 2;

    this.ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    this.ctx.lineWidth = 1;
    this.ctx.beginPath();
    this.ctx.moveTo(mapX, cy);
    this.ctx.lineTo(mapX + mapW, cy);
    this.ctx.moveTo(cx, mapY);
    this.ctx.lineTo(cx, mapY + mapH);
    this.ctx.stroke();

    for (const el of elements) {
      const rx = cx + el.x * scale;
      const ry = cy + el.y * scale;
      const rw = Math.max(3, el.width * scale);
      const rh = Math.max(3, el.height * scale);

      this.ctx.fillStyle = el.color || '#60a5fa';
      this.ctx.beginPath();
      this.ctx.roundRect(rx, ry, rw, rh, 1.5);
      this.ctx.fill();
    }

    const camW = (viewW / this.camera.zoom) * scale;
    const camH = (viewH / this.camera.zoom) * scale;
    const camX = cx + (this.camera.x - viewW / (2 * this.camera.zoom)) * scale;
    const camY = cy + (this.camera.y - viewH / (2 * this.camera.zoom)) * scale;

    this.ctx.fillStyle = 'rgba(59, 130, 246, 0.14)';
    this.ctx.strokeStyle = '#3b82f6';
    this.ctx.lineWidth = 1.5;
    this.ctx.beginPath();
    this.ctx.roundRect(camX, camY, camW, camH, 3);
    this.ctx.fill();
    this.ctx.stroke();

    this.ctx.fillStyle = '#64748b';
    this.ctx.font = '600 8px system-ui, sans-serif';
    this.ctx.fillText('MAP', mapX + 8, mapY + 14);

    this.ctx.restore();
  }

  // --- Interaction Event Listeners ---
  private setupEventListeners(): void {
    this.canvas.addEventListener('pointerenter', () => this.handlePointerEnter());
    this.canvas.addEventListener('pointerleave', () => this.handlePointerLeave());
    this.canvas.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    window.addEventListener('pointermove', (e) => this.handlePointerMove(e));
    window.addEventListener('pointerup', (e) => this.handlePointerUp(e));
    this.canvas.addEventListener('wheel', (e) => this.handleWheel(e), { passive: false });
    this.canvas.addEventListener('dblclick', (e) => this.handleDoubleClick(e));

    // Drag-and-drop Image files onto canvas
    this.canvas.addEventListener('dragover', (e) => e.preventDefault());
    this.canvas.addEventListener('drop', (e) => this.handleFileDrop(e));
  }

  private handlePointerEnter(): void {
    if (!this.isPanning && !this.activeHandle) {
      this.canvas.style.cursor = 'none';
    }
  }

  private handlePointerLeave(): void {
    if (!this.isDragging && !this.isPanning && !this.isMarqueeActive && !this.activeHandle) {
      this.localUser.cursor = null;
      this.canvas.style.cursor = 'default';
    }
  }

  private handlePointerDown(e: PointerEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.screenToWorld(sx, sy);

    if (e.button === 1 || this.currentTool === 'pan' || (e.shiftKey && this.currentTool === 'pan')) {
      this.isPanning = true;
      this.panStart = { x: e.clientX, y: e.clientY };
      this.cameraStart = { ...this.camera };
      this.canvas.style.cursor = 'grabbing';
      return;
    }

    if (e.button === 0) {
      // 0. Minimap click & drag navigation
      if (this.showMinimap) {
        const dpr = window.devicePixelRatio || 1;
        const w = this.canvas.width / dpr;
        const h = this.canvas.height / dpr;
        const mapW = 160;
        const mapH = 110;
        const mapX = w - mapW - 16;
        const mapY = h - mapH - 42;

        if (sx >= mapX && sx <= mapX + mapW && sy >= mapY && sy <= mapY + mapH) {
          this.isMinimapDragging = true;
          const radarRange = 3000;
          const scale = mapW / radarRange;
          const cx = mapX + mapW / 2;
          const cy = mapY + mapH / 2;
          const targetWorldX = Math.round((sx - cx) / scale);
          const targetWorldY = Math.round((sy - cy) / scale);
          this.setCamera(targetWorldX, targetWorldY, this.camera.zoom);
          return;
        }
      }

      // 1. Conflict Badge click check
      for (const el of this.elements.values()) {
        if (!el.deleted && el.conflict) {
          const s = this.worldToScreen(el.x, el.y);
          const sw = el.width * this.camera.zoom;
          const badgeH = Math.max(22, 26 * this.camera.zoom);
          const badgeW = Math.max(210, sw);
          const badgeY = s.y - badgeH - 6;

          if (sx >= s.x && sx <= s.x + badgeW && sy >= badgeY && sy <= badgeY + badgeH) {
            this.callbacks.onResolveConflict?.(el.id, true);
            window.dispatchEvent(
              new CustomEvent('resolve-conflict', { detail: { id: el.id, keepOther: true } })
            );
            return;
          }
        }
      }

      // 2. Check Resize Handles if single element selected
      if (this.selectedIds.size === 1) {
        const selId = Array.from(this.selectedIds)[0];
        const el = this.elements.get(selId);
        if (el && !el.deleted && !el.locked) {
          const handleHit = this.hitTestHandles(sx, sy, el);
          if (handleHit) {
            this.activeHandle = handleHit;
            this.resizeStartBox = {
              x: el.x,
              y: el.y,
              width: el.width,
              height: el.height,
              rotation: el.rotation || 0
            };
            this.resizeStartPointer = { x: world.x, y: world.y };
            this.callbacks.onDragStart?.();
            return;
          }
        }
      }

      // 3. Hit test element
      const hitElement = this.hitTest(world.x, world.y);

      if (this.currentTool === 'connector' && hitElement) {
        if (!this.connectingFromId) {
          this.connectingFromId = hitElement.id;
          this.setSelectedId(hitElement.id);
        } else if (this.connectingFromId !== hitElement.id) {
          const fromId = this.connectingFromId;
          const toId = hitElement.id;
          this.connectingFromId = null;
          if (this.callbacks.onCreateConnector) {
            this.callbacks.onCreateConnector(fromId, toId);
          } else {
            window.dispatchEvent(new CustomEvent('create-connector', { detail: { fromId, toId } }));
          }
        }
        return;
      }

      if (hitElement) {
        if (e.shiftKey) {
          // Toggle in multi-selection
          if (this.selectedIds.has(hitElement.id)) {
            this.selectedIds.delete(hitElement.id);
          } else {
            this.selectedIds.add(hitElement.id);
          }
          this.callbacks.onSelectionChange?.(Array.from(this.selectedIds));
          this.callbacks.onElementSelected?.(this.getSelectedId());
        } else {
          if (!this.selectedIds.has(hitElement.id)) {
            this.setSelectedId(hitElement.id);
          }
        }

        // Start Dragging for all selected items
        this.isDragging = true;
        this.draggingId = hitElement.id;
        this.dragStartWorld = { x: world.x, y: world.y };
        this.dragElementStartPositions.clear();
        this.selectedIds.forEach((id) => {
          const sel = this.elements.get(id);
          if (sel && !sel.locked) {
            this.dragElementStartPositions.set(id, { x: sel.x, y: sel.y });
          }
        });
        this.callbacks.onDragStart?.();
      } else {
        // Clicked on empty canvas space
        if (!e.shiftKey) {
          this.setSelectedIds([]);
        }

        if (this.currentTool === 'select') {
          // Start Marquee Rubberband selection
          this.isMarqueeActive = true;
          this.marqueeStart = { x: world.x, y: world.y };
          this.marqueeEnd = { x: world.x, y: world.y };
        }
      }
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.screenToWorld(sx, sy);

    const isInside = sx >= 0 && sx <= rect.width && sy >= 0 && sy <= rect.height;
    if (isInside) {
      this.localUser.cursor = { x: world.x, y: world.y };
      if (!this.isPanning && !this.activeHandle) {
        this.canvas.style.cursor = 'none';
      }
      this.callbacks.onCursorMove?.(world.x, world.y, Array.from(this.selectedIds));
    } else if (!this.isDragging && !this.isPanning && !this.isMarqueeActive && !this.activeHandle) {
      this.localUser.cursor = null;
      this.canvas.style.cursor = 'default';
      return;
    }

    if (this.isMinimapDragging) {
      const dpr = window.devicePixelRatio || 1;
      const w = this.canvas.width / dpr;
      const h = this.canvas.height / dpr;
      const mapW = 160;
      const mapH = 110;
      const mapX = w - mapW - 16;
      const mapY = h - mapH - 42;
      const radarRange = 3000;
      const scale = mapW / radarRange;
      const cx = mapX + mapW / 2;
      const cy = mapY + mapH / 2;
      const targetWorldX = Math.round((sx - cx) / scale);
      const targetWorldY = Math.round((sy - cy) / scale);
      this.setCamera(targetWorldX, targetWorldY, this.camera.zoom);
      return;
    }

    if (this.isPanning) {
      const dx = (e.clientX - this.panStart.x) / this.camera.zoom;
      const dy = (e.clientY - this.panStart.y) / this.camera.zoom;
      this.setCamera(this.cameraStart.x - dx, this.cameraStart.y - dy, this.camera.zoom);
      return;
    }

    // Handle Active Resizing / Rotating
    if (this.activeHandle && this.selectedIds.size === 1) {
      const selId = Array.from(this.selectedIds)[0];
      const el = this.elements.get(selId);
      if (el) {
        if (this.activeHandle === 'rot') {
          // Calculate angle relative to box center
          const cx = this.resizeStartBox.x + this.resizeStartBox.width / 2;
          const cy = this.resizeStartBox.y + this.resizeStartBox.height / 2;
          const rad = Math.atan2(world.y - cy, world.x - cx);
          let deg = Math.round((rad * 180) / Math.PI) + 90;
          if (deg < 0) deg += 360;
          if (e.shiftKey) deg = Math.round(deg / 15) * 15; // 15-deg snap
          el.rotation = deg;
          this.callbacks.onElementRotated?.(selId, deg);
        } else {
          // Resize bounding box
          const dx = world.x - this.resizeStartPointer.x;
          const dy = world.y - this.resizeStartPointer.y;
          let newX = this.resizeStartBox.x;
          let newY = this.resizeStartBox.y;
          let newW = this.resizeStartBox.width;
          let newH = this.resizeStartBox.height;

          if (this.activeHandle.includes('e')) newW = Math.max(40, this.resizeStartBox.width + dx);
          if (this.activeHandle.includes('s')) newH = Math.max(30, this.resizeStartBox.height + dy);
          if (this.activeHandle.includes('w')) {
            const proposedW = Math.max(40, this.resizeStartBox.width - dx);
            newX = this.resizeStartBox.x + (this.resizeStartBox.width - proposedW);
            newW = proposedW;
          }
          if (this.activeHandle.includes('n')) {
            const proposedH = Math.max(30, this.resizeStartBox.height - dy);
            newY = this.resizeStartBox.y + (this.resizeStartBox.height - proposedH);
            newH = proposedH;
          }

          if (e.shiftKey) {
            // Lock aspect ratio
            const ratio = this.resizeStartBox.width / this.resizeStartBox.height;
            newH = Math.round(newW / ratio);
          }

          el.x = Math.round(newX);
          el.y = Math.round(newY);
          el.width = Math.round(newW);
          el.height = Math.round(newH);

          const now = performance.now();
          if (now - this.lastDragCommitTime > 40) {
            this.lastDragCommitTime = now;
            this.callbacks.onElementResized?.(selId, el.x, el.y, el.width, el.height);
          }
        }
      }
      return;
    }

    // Handle Marquee Selection
    if (this.isMarqueeActive) {
      this.marqueeEnd = { x: world.x, y: world.y };
      const mLeft = Math.min(this.marqueeStart.x, this.marqueeEnd.x);
      const mRight = Math.max(this.marqueeStart.x, this.marqueeEnd.x);
      const mTop = Math.min(this.marqueeStart.y, this.marqueeEnd.y);
      const mBottom = Math.max(this.marqueeStart.y, this.marqueeEnd.y);

      const matched: string[] = [];
      this.elements.forEach((el) => {
        if (!el.deleted && el.type !== 'connector') {
          if (
            el.x + el.width >= mLeft &&
            el.x <= mRight &&
            el.y + el.height >= mTop &&
            el.y <= mBottom
          ) {
            matched.push(el.id);
          }
        }
      });
      this.setSelectedIds(matched);
      return;
    }

    // Handle Multi-Item Dragging & Smart Guides
    if (this.isDragging && this.dragElementStartPositions.size > 0) {
      let deltaX = world.x - this.dragStartWorld.x;
      let deltaY = world.y - this.dragStartWorld.y;

      if (this.snapToGridEnabled) {
        deltaX = Math.round(deltaX / this.gridStep) * this.gridStep;
        deltaY = Math.round(deltaY / this.gridStep) * this.gridStep;
      }

      // Compute Smart Guides against stationary objects
      this.activeGuides = [];
      if (this.selectedIds.size === 1 && this.draggingId) {
        const dragEl = this.elements.get(this.draggingId);
        const startPos = this.dragElementStartPositions.get(this.draggingId);
        if (dragEl && startPos) {
          const curX = startPos.x + deltaX;
          const curY = startPos.y + deltaY;
          const snapThreshold = 6;

          for (const other of this.elements.values()) {
            if (other.deleted || this.selectedIds.has(other.id)) continue;
            // X alignment (left, center, right)
            if (Math.abs(curX - other.x) < snapThreshold) {
              deltaX = other.x - startPos.x;
              this.activeGuides.push({
                type: 'x',
                pos: other.x,
                start: Math.min(curY, other.y) - 20,
                end: Math.max(curY + dragEl.height, other.y + other.height) + 20
              });
            }
            // Y alignment (top, center, bottom)
            if (Math.abs(curY - other.y) < snapThreshold) {
              deltaY = other.y - startPos.y;
              this.activeGuides.push({
                type: 'y',
                pos: other.y,
                start: Math.min(curX, other.x) - 20,
                end: Math.max(curX + dragEl.width, other.x + other.width) + 20
              });
            }
          }
        }
      }

      this.dragElementStartPositions.forEach((startPos, id) => {
        const el = this.elements.get(id);
        if (el) {
          el.x = Math.round(startPos.x + deltaX);
          el.y = Math.round(startPos.y + deltaY);
        }
      });

      const now = performance.now();
      if (now - this.lastDragCommitTime > 40) {
        this.lastDragCommitTime = now;
        this.dragElementStartPositions.forEach((startPos, id) => {
          const el = this.elements.get(id);
          if (el) this.callbacks.onElementMoved?.(id, el.x, el.y);
        });
      }
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    this.isMinimapDragging = false;
    this.isMarqueeActive = false;
    this.activeGuides = [];

    if (this.isPanning) {
      this.isPanning = false;
      this.canvas.style.cursor = this.currentTool === 'pan' ? 'grab' : 'default';
    }

    if (this.activeHandle) {
      if (this.selectedIds.size === 1) {
        const selId = Array.from(this.selectedIds)[0];
        const el = this.elements.get(selId);
        if (el) {
          if (this.activeHandle === 'rot') {
            this.callbacks.onElementRotated?.(selId, el.rotation || 0);
          } else {
            this.callbacks.onElementResized?.(selId, el.x, el.y, el.width, el.height);
          }
        }
      }
      this.activeHandle = null;
      this.callbacks.onDragEnd?.();
    }

    if (this.isDragging) {
      this.dragElementStartPositions.forEach((startPos, id) => {
        const el = this.elements.get(id);
        if (el) this.callbacks.onElementMoved?.(id, el.x, el.y);
      });
      this.isDragging = false;
      this.draggingId = null;
      this.dragElementStartPositions.clear();
      this.callbacks.onDragEnd?.();
    }
  }

  private hitTestHandles(sx: number, sy: number, el: CanvasElement): ResizeHandleType | null {
    const s = this.worldToScreen(el.x, el.y);
    const sw = el.width * this.camera.zoom;
    const sh = el.height * this.camera.zoom;
    const r = 10;

    // Check Rotation Handle first
    const rotDist = 24;
    const rotX = s.x + sw / 2;
    const rotY = s.y - 3 - rotDist;
    if (Math.hypot(sx - rotX, sy - rotY) <= r) return 'rot';

    const check = (hx: number, hy: number) => Math.hypot(sx - hx, sy - hy) <= r;
    if (check(s.x - 3, s.y - 3)) return 'nw';
    if (check(s.x + sw / 2, s.y - 3)) return 'n';
    if (check(s.x + sw + 3, s.y - 3)) return 'ne';
    if (check(s.x + sw + 3, s.y + sh / 2)) return 'e';
    if (check(s.x + sw + 3, s.y + sh + 3)) return 'se';
    if (check(s.x + sw / 2, s.y + sh + 3)) return 's';
    if (check(s.x - 3, s.y + sh + 3)) return 'sw';
    if (check(s.x - 3, s.y + sh / 2)) return 'w';

    return null;
  }

  private handleWheel(e: WheelEvent): void {
    e.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
    const newZoom = Math.max(0.15, Math.min(3.0, this.camera.zoom * zoomFactor));

    const worldBefore = this.screenToWorld(mouseX, mouseY);
    this.camera.zoom = newZoom;
    const worldAfter = this.screenToWorld(mouseX, mouseY);

    this.setCamera(
      this.camera.x + (worldBefore.x - worldAfter.x),
      this.camera.y + (worldBefore.y - worldAfter.y),
      newZoom
    );
  }

  private handleDoubleClick(e: MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = this.screenToWorld(sx, sy);

    const hit = this.hitTest(world.x, world.y);
    if (hit) {
      this.callbacks.onRequestEdit?.(hit.id);
    }
  }

  private handleFileDrop(e: DragEvent): void {
    e.preventDefault();
    if (!e.dataTransfer || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    const file = e.dataTransfer.files[0];
    if (!file.type.startsWith('image/')) return;

    const reader = new FileReader();
    reader.onload = (loadEvt) => {
      const dataUrl = loadEvt.target?.result as string;
      if (dataUrl) {
        const rect = this.canvas.getBoundingClientRect();
        const world = this.screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
        window.dispatchEvent(
          new CustomEvent('insert-image-element', {
            detail: { x: world.x, y: world.y, imageUrl: dataUrl, caption: file.name }
          })
        );
      }
    };
    reader.readAsDataURL(file);
  }

  private hitTest(wx: number, wy: number): CanvasElement | null {
    const candidates = this.spatialGrid.queryPoint(wx, wy);
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => b.zIndex - a.zIndex);
    for (const el of candidates) {
      if (el.deleted || el.hidden) continue;
      if (el.type === 'circle') {
        const radius = el.width / 2;
        const cx = el.x + radius;
        const cy = el.y + radius;
        const dist = Math.hypot(wx - cx, wy - cy);
        if (dist <= radius) return el;
      } else {
        return el;
      }
    }
    return null;
  }

  public resizeCanvas(): void {
    if (!this.container) return;
    const dpr = window.devicePixelRatio || 1;
    const rect = this.container.getBoundingClientRect();
    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this.cameraListeners.forEach((cb) => cb());
  }

  public destroy(): void {
    if (this.animationFrameId) cancelAnimationFrame(this.animationFrameId);
    this.resizeObserver?.disconnect();
    this.pixiApp?.destroy(true, { children: true, texture: true });
    this.canvas.remove();
  }
}
