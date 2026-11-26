import type { CanvasElement } from '../types/canvas';
import type { CRDTStore } from '../store/crdt';
import type { CanvasEngine } from '../canvas/controller';

export class ExportImportManager {
  /**
   * Export Canvas to Scalable Vector Graphics (SVG)
   */
  public static exportToSVG(elements: CanvasElement[]): string {
    const active = elements.filter((e) => !e.deleted);
    if (active.length === 0) {
      return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><text x="50" y="50" fill="#fff">Canvas is empty</text></svg>`;
    }

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const el of active) {
      if (el.type === 'connector') continue;
      minX = Math.min(minX, el.x);
      minY = Math.min(minY, el.y);
      maxX = Math.max(maxX, el.x + el.width);
      maxY = Math.max(maxY, el.y + el.height);
    }

    const padding = 60;
    const width = maxX - minX + padding * 2;
    const height = maxY - minY + padding * 2;
    const viewBox = `${minX - padding} ${minY - padding} ${width} ${height}`;

    let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${width}" height="${height}">\n`;
    svg += `  <rect x="${minX - padding}" y="${minY - padding}" width="${width}" height="${height}" fill="#0a0f1d"/>\n`;

    // Connectors first
    active
      .filter((e) => e.type === 'connector')
      .forEach((conn) => {
        const from = elements.find((e) => e.id === conn.fromId);
        const to = elements.find((e) => e.id === conn.toId);
        if (from && to) {
          const x1 = from.x + from.width;
          const y1 = from.y + from.height / 2;
          const x2 = to.x;
          const y2 = to.y + to.height / 2;
          svg += `  <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${conn.color || '#60a5fa'}" stroke-width="2.5" />\n`;
        }
      });

    // Shapes & Text
    active
      .filter((e) => e.type !== 'connector')
      .forEach((el) => {
        const escaped = (el.text || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');

        if (el.type === 'circle') {
          const r = el.width / 2;
          svg += `  <circle cx="${el.x + r}" cy="${el.y + r}" r="${r}" fill="${el.color}" stroke="rgba(0,0,0,0.15)" stroke-width="1.5" />\n`;
        } else {
          svg += `  <rect x="${el.x}" y="${el.y}" width="${el.width}" height="${el.height}" rx="8" fill="${el.color}" stroke="rgba(0,0,0,0.15)" stroke-width="1.5" />\n`;
        }
        svg += `  <text x="${el.x + 16}" y="${el.y + 28}" fill="#0f172a" font-family="system-ui, sans-serif" font-size="14" font-weight="600">${escaped.slice(0, 30)}</text>\n`;
      });

    svg += `</svg>`;
    return svg;
  }

  /**
   * Export to JSON with Schema Versioning
   */
  public static exportToJSON(store: CRDTStore): string {
    const elements = Array.from(store.getAllElements().values()).filter((e) => !e.deleted);
    const data = {
      version: '2.0.0',
      exportedAt: new Date().toISOString(),
      roomName: store.roomName,
      elementsCount: elements.length,
      elements,
      votingSession: store.getVotingSession(),
      activityLog: store.getActivityLog().slice(0, 50)
    };
    return JSON.stringify(data, null, 2);
  }

  /**
   * Import from JSON
   */
  public static importFromJSON(
    jsonStr: string,
    store: CRDTStore,
    replaceExisting = false
  ): { success: boolean; importedCount: number; error?: string } {
    try {
      const data = JSON.parse(jsonStr);
      if (!data.elements || !Array.isArray(data.elements)) {
        return { success: false, importedCount: 0, error: 'Invalid file format: missing elements array' };
      }

      if (replaceExisting) {
        store.clearAll();
      }

      let count = 0;
      store.transact(() => {
        data.elements.forEach((el: any) => {
          if (!el.deleted) {
            store.createElement(
              el.type || 'sticky',
              el.x || 0,
              el.y || 0,
              el.text || '',
              el.color,
              el.width || 220,
              el.height || 140,
              el.fromId,
              el.toId,
              {
                task: el.task,
                comments: el.comments,
                reactions: el.reactions,
                votes: el.votes,
                rotation: el.rotation,
                opacity: el.opacity,
                locked: el.locked
              }
            );
            count++;
          }
        });
      });

      return { success: true, importedCount: count };
    } catch (e: any) {
      return { success: false, importedCount: 0, error: e.message };
    }
  }

  /**
   * Export Tasks to CSV format
   */
  public static exportTasksToCSV(elements: CanvasElement[]): string {
    const tasks = elements.filter((e) => !e.deleted && e.task);
    let csv = 'ID,Title,Assignee,Priority,Status,DueDate,Completed,Color,X,Y\n';

    tasks.forEach((t) => {
      const title = `"${(t.task?.title || t.text).replace(/"/g, '""')}"`;
      const assignee = `"${t.task?.assignee || 'Unassigned'}"`;
      const priority = t.task?.priority || 'medium';
      const status = t.task?.status || 'todo';
      const dueDate = t.task?.dueDate || '';
      const completed = t.task?.completed ? 'true' : 'false';
      csv += `${t.id},${title},${assignee},${priority},${status},${dueDate},${completed},${t.color},${t.x},${t.y}\n`;
    });

    return csv;
  }

  /**
   * Trigger Download of any blob/text content in browser
   */
  public static triggerDownload(content: string, filename: string, mimeType: string): void {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }
}
