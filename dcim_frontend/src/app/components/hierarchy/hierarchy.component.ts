import { Component, OnInit, ViewChild, ElementRef, Inject } from '@angular/core';
import { CommonModule, isPlatformBrowser } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { MatTreeModule, MatTreeNestedDataSource } from '@angular/material/tree';
import { MatIconModule } from '@angular/material/icon';
import { MatButtonModule } from '@angular/material/button';
import { NestedTreeControl } from '@angular/cdk/tree';
import { environment } from '../../../environments/environment';
import { MatCardModule } from '@angular/material/card';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { RouterModule, Router } from '@angular/router';
import { TitleService } from '../../shared/Services/title.service';
import { HierarchyStateService } from '../../shared/Services/hierarchy-state.service';
import { FormsModule, ReactiveFormsModule, FormControl } from '@angular/forms';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatAutocompleteModule } from '@angular/material/autocomplete';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Menu, SubMenu } from '../../menu.enum';
import { Observable } from 'rxjs';
import { map, startWith } from 'rxjs/operators';
import Chart from 'chart.js/auto';
import { PLATFORM_ID } from '@angular/core';

interface LocationNode {
    id: number;
    name: string;
    type: string;
    children?: LocationNode[];
    // Capacity info
    used_space?: number;
    total_space?: number; // Added to aggregate capacity at higher levels
    // Rack specific
    status?: string;
    height?: number;
    available_space?: number;
    devices?: number;
}

interface SpaceStats {
    used_space: number;
    available_space: number;
    total_space: number;
    used_space_percent: number;
    available_space_percent: number;
    unit: string;
}

interface DeviceStats {
    total_devices: number;
    active_devices: number;
    inactive_devices: number;
}

interface DeviceTypeBreakdown {
    device_type: string;
    count: number;
}

interface OverviewCounts {
    buildings?: number;
    wings?: number;
    floors?: number;
    datacenters?: number;
    racks?: number;
    devices?: number;
}

interface OverviewResponse {
    id: number;
    name: string;
    type: string;
    counts?: OverviewCounts;
    space_stats: SpaceStats;
    device_stats?: DeviceStats;
    device_type_breakdown?: DeviceTypeBreakdown[];
}

@Component({
    selector: 'app-hierarchy',
    standalone: true,
    imports: [
        CommonModule,
        MatTreeModule,
        MatIconModule,
        MatButtonModule,
        MatCardModule,
        MatProgressSpinnerModule,
        RouterModule,
        FormsModule,
        ReactiveFormsModule,
        MatFormFieldModule,
        MatInputModule,
        MatSelectModule,
        MatAutocompleteModule,
        MatTooltipModule
    ],
    templateUrl: './hierarchy.component.html',
    styleUrls: ['./hierarchy.component.scss']
})
export class HierarchyComponent implements OnInit {
    treeControl = new NestedTreeControl<LocationNode>(node => node.children);
    dataSource = new MatTreeNestedDataSource<LocationNode>();

    selectedNode: LocationNode | null = null;
    isLoading = true;

    // Search & Filter Properties
    searchQuery = '';
    sortOption = 'name_asc'; // name_asc, name_desc, type
    filterType = 'all';

    // Global Search Properties
    globalSearchControl = new FormControl('');
    filteredGlobalOptions: Observable<LocationNode[]> | undefined;

    // Overview API data
    overviewData: OverviewResponse | null = null;
    isOverviewLoading = false;

    // Chart.js for device type breakdown
    @ViewChild('deviceTypeChart') deviceTypeChartRef?: ElementRef<HTMLCanvasElement>;
    private deviceTypeChart?: Chart;

    constructor(
        private http: HttpClient,
        private router: Router,
        private titleService: TitleService,
        private stateService: HierarchyStateService,
        @Inject(PLATFORM_ID) private platformId: Object
    ) { }

    ngOnInit(): void {
        this.titleService.updateTitle('BUILDINGS');
        this.loadHierarchy();

        // Subscribe to expansion changes to save state
        this.treeControl.expansionModel.changed.subscribe(change => {
            const expandedIds = new Set<number>();
            this.treeControl.expansionModel.selected.forEach(node => expandedIds.add(node.id));
            this.stateService.setExpanded(expandedIds);
        });

        this.filteredGlobalOptions = this.globalSearchControl.valueChanges.pipe(
            startWith(''),
            map(value => {
                const searchVal = value as string | LocationNode;
                const name = typeof searchVal === 'string' ? searchVal : searchVal?.name;
                return name ? this._filterGlobals(name as string) : [];
            })
        );
    }

    ngOnDestroy(): void {
        if (isPlatformBrowser(this.platformId) && this.deviceTypeChart) {
            this.deviceTypeChart.destroy();
        }
    }

    displayFn(node: LocationNode): string {
        return node && node.name ? node.name : '';
    }

    private _filterGlobals(name: string): LocationNode[] {
        const filterValue = name.toLowerCase();
        const results: LocationNode[] = [];

        if (!this.dataSource.data) return [];

        const searchNodes = (nodes: LocationNode[]) => {
            for (const node of nodes) {
                if (node.name.toLowerCase().includes(filterValue)) {
                    results.push(node);
                }
                if (node.children) {
                    searchNodes(node.children);
                }
            }
        };

        searchNodes(this.dataSource.data);
        return results.slice(0, 50); // Limit results to 50 for performance
    }

    onGlobalOptionSelected(event: any): void {
        const node = event.option.value as LocationNode;
        if (node) {
            this.selectNode(node);
        }
    }

    loadHierarchy(): void {
        this.isLoading = true;
        this.http.get<LocationNode[]>(`${environment.apiUrl}/api/dcim/hierarchy`)
            .subscribe({
                next: (data) => {
                    let buildings = data.flatMap(location => location.children || []);

                    const dashboardLoc = localStorage.getItem('dashboard_location_name');
                    if (dashboardLoc) {
                        // If specific location is selected, filter the root nodes (Locations) to find the match
                        // The API returns an array of root locations (e.g. Mumbai, NDR). 
                        // However, the code above flattens them to 'buildings' which implies the structure might be:
                        // Root -> Location -> Building? 
                        // Let's look at line 82: `const buildings = data.flatMap(location => location.children || []);`
                        // If 'data' is the list of locations (Mumbai, Delhi), then 'location.children' are likely the buildings.
                        // Wait, if the user clicks "Mumbai", they expect to see Mumbai node? Or just buildings in Mumbai?
                        // User said "show heirarchy page with buildiings of that location only".
                        // If the tree structure is Location -> Building -> Floor -> Room -> Rack...
                        // Then we should probably filter 'data' (the locations) directly.

                        // Let's correct the assumption. If `data` is [Mumbai, Delhi], and we want only Mumbai.
                        const filteredLocations = data.filter(loc => loc.name === dashboardLoc);

                        // If we found the location, we use IT as the root, or its children?
                        // The original code was `data.flatMap(location => location.children || [])`.
                        // This suggests the tree view starts at BUILDING level, not LOCATION level?
                        // Let's check the HTML/Tree structure again.
                        // Line 33: node.type === 'Location' ? 'public' ...
                        // So Locations ARE in the tree.

                        // If the original code was skipping the top level Location node, that might be why it did flatMap.
                        // Let's preserve the original behavior for "All Buildings" but filter for specific location.

                        if (filteredLocations.length > 0) {
                            // If we want to show the Location Node itself (e.g. Mumbai) as the root
                            // We should probably just use filteredLocations.

                            // BUT, the previous code was: `buildings = data.flatMap(location => location.children || []);`
                            // This implies the previous view HID the Location node and started at Building.
                            // If the user wants "hierarchy page with buildings of THAT location", maybe they want to see the Buildings.

                            buildings = filteredLocations.flatMap(location => location.children || []);
                        } else {
                            // Showing empty is safer if filtered.
                            buildings = [];
                        }
                    } else {
                        // All Buildings mode: Reset selection so we don't auto-select a random rack/node
                        this.selectedNode = null;
                        this.stateService.setSelected(null);
                        // Optional: Collapse all or keep expanded? 
                        // "show tree of all buildings. let user select which to expand later"
                        // This implies starting fresh.
                        this.stateService.setExpanded(new Set());
                        this.treeControl.collapseAll();
                    }

                    this.dataSource.data = buildings;

                    // Only restore state if we are NOT in "All Buildings" mode, OR if we decide 
                    // that persistent state is only desired within a session context where the user didn't explicitly ask for "All".
                    // But if the user clicks "All Buildings" from dashboard, it feels like a reset.
                    if (dashboardLoc) {
                        this.titleService.setLoc(dashboardLoc);
                        this.restoreState();
                    } else {
                        // All Buildings mode
                        this.titleService.setLoc('All Buildings');
                    }

                    this.isLoading = false;
                },
                error: (err) => {
                    console.error('Failed to load hierarchy', err);
                    this.isLoading = false;
                }
            });
    }

    restoreState(): void {
        const expandedIds = this.stateService.getExpanded();
        const selectedId = this.stateService.getSelected();

        const restoreNode = (nodes: LocationNode[]) => {
            for (const node of nodes) {
                if (expandedIds.has(node.id)) {
                    this.treeControl.expand(node);
                }
                if (selectedId && node.id === selectedId) {
                    this.selectedNode = node;
                }
                if (node.children) {
                    restoreNode(node.children);
                }
            }
        };

        if (this.dataSource.data) {
            restoreNode(this.dataSource.data);
        }
    }

    hasChild = (_: number, node: LocationNode) => !!node.children && node.children.length > 0;

    selectNode(node: LocationNode): void {
        if (node.type === 'Device') {
            // Navigate to Device Details
            this.router.navigate([Menu.Device_Management, SubMenu.Devices, node.name]);

            // For state persistence: Save the PARENT RACK as the selected node,
            // so when the user comes back, they see the Rack overview (list of devices)
            // instead of the single device selected in the tree.
            const path = this.findPath(this.dataSource.data, node);
            if (path && path.length >= 2) {
                const parentRack = path[path.length - 2];
                this.selectedNode = parentRack;
                this.stateService.setSelected(parentRack.id);
                this.expandParents(parentRack);
            } else {
                // Fallback if no parent found (unlikely)
                this.selectedNode = node;
                this.stateService.setSelected(node.id);
                this.expandParents(node);
            }
        } else {
            this.selectedNode = node;
            this.stateService.setSelected(node.id);

            // Auto-expand the tree to show this node
            this.expandParents(node);
        }

        // Load overview stats for the selected node
        if (node.type !== 'Device') {
            this.loadOverview(node);
        }

        // For Rack, we now just select it to show children (devices) in the overview
    }

    expandParents(node: LocationNode): void {
        const path = this.findPath(this.dataSource.data, node);
        if (path) {
            path.forEach(parent => this.treeControl.expand(parent));
        }
    }

    findPath(nodes: LocationNode[], target: LocationNode): LocationNode[] | null {
        for (const node of nodes) {
            if (node === target) {
                return [node];
            }
            if (node.children) {
                const childPath = this.findPath(node.children, target);
                if (childPath) {
                    return [node, ...childPath];
                }
            }
        }
        return null;
    }

    private mapEntityType(nodeType: string): string {
        switch (nodeType) {
            case 'Location':
                return 'location';
            case 'Building':
                return 'building';
            case 'Wing':
                return 'wing';
            case 'Floor':
                return 'floor';
            case 'Datacenter':
                return 'datacenter';
            case 'Rack':
                return 'rack';
            default:
                return 'rack';
        }
    }

    loadOverview(node: LocationNode): void {
        if (!node?.name || !node?.type) {
            this.overviewData = null;
            return;
        }

        const entityType = this.mapEntityType(node.type);
        const encodedName = encodeURIComponent(node.name);

        let hierarchyParams: { [key: string]: string } = {};
        hierarchyParams = this.buildHierarchyParams(node);
        this.isOverviewLoading = true;

        this.http.get<OverviewResponse>(
            `${environment.apiUrl}/api/dcim/overview/${encodedName}`,
            {
                params: {
                    entity_type: entityType,
                    ...hierarchyParams
                }
            }
        ).subscribe({
            next: (data) => {
                this.overviewData = data;
                this.isOverviewLoading = false;

                if (isPlatformBrowser(this.platformId)) {
                    setTimeout(() => this.updateDeviceTypeChart(), 0);
                }
            },
            error: (err) => {
                console.error('Failed to load overview data', err);
                this.overviewData = null;
                this.isOverviewLoading = false;

                if (this.deviceTypeChart) {
                    this.deviceTypeChart.destroy();
                    this.deviceTypeChart = undefined;
                }
            }
        });
    }


    private buildHierarchyParams(node: LocationNode): { [key: string]: string } {
        const params: { [key: string]: string } = {};

        const location = localStorage.getItem('dashboard_location_name');
        if (location) {
            params['location'] = location;
        }

        const path = this.findPath(this.dataSource.data, node);
        if (!path) return params;
        for (const n of path) {
            if (n === node) break;
            switch (n.type) {
                case 'Building':
                    params['building'] = n.name;
                    break;
                case 'Wing':
                    params['wing'] = n.name;
                    break;
                case 'Floor':
                    params['floor'] = n.name;
                    break;
                case 'Datacenter':
                    params['datacenter'] = n.name;
                    break;
            }
        }

        return params;
    }



    private updateDeviceTypeChart(): void {
        if (!isPlatformBrowser(this.platformId)) {
            return;
        }

        if (!this.overviewData || !this.overviewData.device_type_breakdown) {
            if (this.deviceTypeChart) {
                this.deviceTypeChart.destroy();
                this.deviceTypeChart = undefined;
            }
            return;
        }

        if (!this.deviceTypeChartRef) {
            // If the canvas is not yet rendered due to *ngIf, retry shortly
            setTimeout(() => this.updateDeviceTypeChart(), 50);
            return;
        }

        const labels = this.overviewData.device_type_breakdown.map(d => d.device_type);
        const data = this.overviewData.device_type_breakdown.map(d => d.count);

        const ctx = this.deviceTypeChartRef.nativeElement.getContext('2d');
        if (!ctx) {
            return;
        }

        if (this.deviceTypeChart) {
            this.deviceTypeChart.destroy();
        }

        this.deviceTypeChart = new Chart(ctx, {
            type: 'bar',
            data: {
                labels,
                datasets: [
                    {
                        label: 'Devices',
                        data,
                        backgroundColor: '#3b82f6',
                        borderColor: '#2563eb',
                        borderWidth: 1,
                        borderRadius: 6,
                        // Keep bars readable with many categories (up to ~20)
                        categoryPercentage: 0.5,
                        barPercentage: 0.7,
                        maxBarThickness: 22,
                        minBarLength: 4
                    }
                ]
            },
            options: {
                plugins: {
                    legend: {
                        display: false
                    }
                },
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    x: {
                        stacked: false,
                        ticks: {
                            autoSkip: false,
                            maxRotation: 0,
                            minRotation: 0
                        },
                        grid: {
                            display: false
                        },
                        title: {
                            display: true,
                            text: 'Device Types'
                        }
                    },
                    y: {
                        beginAtZero: true,
                        title: {
                            display: true,
                            text: 'Count'
                        },
                        ticks: {
                            precision: 0
                        },
                        grid: {
                            display: false
                        }
                    }
                }
            }
        });
    }

    // Note: children list and filters have been removed from the UI,
    // so helper getters for filtered children/types are no longer needed.
}
