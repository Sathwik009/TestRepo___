import { Injectable } from '@angular/core';

@Injectable({
    providedIn: 'root'
})
export class HierarchyStateService {
    private expandedNodeIds: Set<number> = new Set();
    private selectedNodeId: number | null = null;

    constructor() { }

    setExpanded(ids: Set<number>): void {
        this.expandedNodeIds = ids;
    }

    getExpanded(): Set<number> {
        return this.expandedNodeIds;
    }

    addExpanded(id: number): void {
        this.expandedNodeIds.add(id);
    }

    removeExpanded(id: number): void {
        this.expandedNodeIds.delete(id);
    }

    setSelected(id: number | null): void {
        this.selectedNodeId = id;
    }

    getSelected(): number | null {
        return this.selectedNodeId;
    }

    clear(): void {
        this.expandedNodeIds.clear();
        this.selectedNodeId = null;
    }
}
