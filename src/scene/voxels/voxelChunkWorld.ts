import type { MapGrid } from "../../data/mapGrid";
import type { EditorActor } from "../../editor/actors";
import { ChunkedCellIndex } from "../../editor/chunkedCellIndex";
import type { Cell } from "../../editor/cells";
import type { ActorRenderChange, ActorRenderState } from "../../editor/editDelta";
import type { VoxelMeshJob } from "./meshInWorker";
import type { VoxelDescriptor } from "./greedyMesher";
import type { HaloRevisionVector, VoxelMeshCorrelation } from "./voxelMesherProtocol";
import type { VoxelChunkOrigin } from "./voxelMeshArena";

export const VOXEL_CHUNK_SIZE = 16;
const VOXEL_CHUNK_VOLUME = VOXEL_CHUNK_SIZE ** 3;

const NEIGHBOURS = [
  [-1, 0, 0], [1, 0, 0],
  [0, -1, 0], [0, 1, 0],
  [0, 0, -1], [0, 0, 1],
] as const;

export interface VoxelSourceBatch {
  /** Added to each local cell; omitted for already-global test or caller data. */
  readonly origin?: readonly [number, number, number];
  readonly recordIndexes: Uint32Array;
  /** Grid cells, three Uint16 values per record. */
  readonly cells: Uint16Array;
  readonly itemIds: Uint16Array;
  /** Final linear dye, quantised to three bytes per record. */
  readonly colors: Uint8Array;
  readonly rotations?: Uint8Array;
}

export interface VoxelSurfaceRef {
  readonly assetKey: string;
  readonly materialKey: string;
  readonly color?: readonly [number, number, number];
}

export interface VoxelSurfaceResolver {
  /** Null keeps the actor on the ordinary ActorBatch path. */
  surfaceFor(itemId: number, color: readonly [number, number, number]): VoxelSurfaceRef | null;
  /** Apply paintability and partial-dye rules to a live editor actor. */
  colorForActor(actor: EditorActor): [number, number, number];
}

interface VoxelEntry {
  readonly cell: Cell;
  readonly descriptorId: number;
}

interface VoxelChunk {
  readonly coords: [number, number, number];
  readonly descriptors: Uint32Array;
  readonly boundaryRevisions: [number, number, number, number, number, number];
  revision: number;
  count: number;
}

export interface VoxelChunkJob {
  readonly key: string;
  readonly origin: VoxelChunkOrigin;
  readonly job: VoxelMeshJob;
}

function chunkKey(coords: readonly number[]): string {
  return `${coords[0]}:${coords[1]}:${coords[2]}`;
}

function chunkCoords(cell: Cell): [number, number, number] {
  return [
    Math.floor(cell[0] / VOXEL_CHUNK_SIZE),
    Math.floor(cell[1] / VOXEL_CHUNK_SIZE),
    Math.floor(cell[2] / VOXEL_CHUNK_SIZE),
  ];
}

function localOffset(cell: Cell): number {
  const x = cell[0] & (VOXEL_CHUNK_SIZE - 1);
  const y = cell[1] & (VOXEL_CHUNK_SIZE - 1);
  const z = cell[2] & (VOXEL_CHUNK_SIZE - 1);
  return (z * VOXEL_CHUNK_SIZE + y) * VOXEL_CHUNK_SIZE + x;
}

function descriptorKey(itemId: number, red: number, green: number, blue: number): number {
  // Item ids are persisted as Uint16 and RGB is quantised to bytes, so this
  // collision-free 40-bit key stays exactly representable by a JS number.
  return itemId * 0x1000000 + red * 0x10000 + green * 0x100 + blue;
}

function copyCell(cell: readonly number[]): Cell {
  return [cell[0], cell[1], cell[2]];
}

function entriesEqual(a: VoxelEntry | null, b: VoxelEntry | null): boolean {
  return a === b || (a !== null && b !== null
    && a.descriptorId === b.descriptorId
    && a.cell[0] === b.cell[0]
    && a.cell[1] === b.cell[1]
    && a.cell[2] === b.cell[2]);
}

function stateActor(state: ActorRenderState): EditorActor | null {
  return state.kind === "overlay" ? state.actor : null;
}

/** Sparse editable voxel ownership and the revisioned snapshots sent to the mesher. */
export class VoxelChunkWorld {
  readonly occupancy: ChunkedCellIndex;
  private readonly chunks = new Map<string, VoxelChunk>();
  /** Dense source records: descriptor zero means this ID is not a source voxel. */
  private readonly sourceCells: Int32Array;
  private readonly sourceDescriptorIds: Uint32Array;
  /** Source IDs above the dense prefix are rare and do not justify a huge holey array. */
  private readonly sparseSourceById = new Map<number, VoxelEntry>();
  /** Only positive source IDs whose current state differs from the typed source table. */
  private readonly currentSourceOverrides = new Map<number, VoxelEntry | null>();
  /** Negative editor IDs and positive overlays with no voxel in the source table. */
  private readonly addedById = new Map<number, VoxelEntry>();
  private readonly descriptorByKey = new Map<number, number>();
  private readonly descriptors: VoxelDescriptor[] = [{ occludes: false, faces: [0, 0, 0, 0, 0, 0] }];
  private readonly surfaceByMergeKey = new Map<number, VoxelSurfaceRef>();
  private actorCountValue = 0;

  constructor(
    readonly grid: MapGrid,
    private readonly resolver: VoxelSurfaceResolver,
    source?: VoxelSourceBatch | readonly VoxelSourceBatch[] | null,
  ) {
    this.occupancy = new ChunkedCellIndex(grid);
    const batches = source ? (Array.isArray(source) ? source : [source]) : [];
    const denseCapacity = this.denseSourceCapacity(batches);
    this.sourceCells = new Int32Array(denseCapacity * 3);
    this.sourceDescriptorIds = new Uint32Array(denseCapacity);
    for (const batch of batches) this.loadSource(batch);
    this.initializeSourceWorld();
  }

  /** Keep a dense prefix while bounding pathological source-index holes. */
  private denseSourceCapacity(source: readonly VoxelSourceBatch[]): number {
    let count = 0;
    let maximum = -1;
    for (const batch of source) {
      count += batch.recordIndexes.length;
      for (const id of batch.recordIndexes) maximum = Math.max(maximum, id);
    }
    if (count === 0) return 0;
    const denseBudget = Math.max(1024, count * 2);
    return Math.min(maximum + 1, denseBudget);
  }

  private chunkForCell(cell: Cell, create: boolean): VoxelChunk | undefined {
    const coords = chunkCoords(cell);
    const key = chunkKey(coords);
    let chunk = this.chunks.get(key);
    if (!chunk && create) {
      chunk = {
        coords,
        descriptors: new Uint32Array(VOXEL_CHUNK_VOLUME),
        boundaryRevisions: [0, 0, 0, 0, 0, 0],
        revision: 0,
        count: 0,
      };
      this.chunks.set(key, chunk);
    }
    return chunk;
  }

  private descriptorForChannels(itemId: number, red: number, green: number, blue: number): number | null {
    const key = descriptorKey(itemId, red, green, blue);
    const existing = this.descriptorByKey.get(key);
    if (existing !== undefined) return existing;
    const surface = this.resolver.surfaceFor(itemId, [red, green, blue]);
    if (!surface) return null;
    const mergeKey = this.descriptors.length;
    this.descriptorByKey.set(key, mergeKey);
    this.descriptors.push({ occludes: true, faces: [mergeKey, mergeKey, mergeKey, mergeKey, mergeKey, mergeKey] });
    this.surfaceByMergeKey.set(mergeKey, surface);
    return mergeKey;
  }

  private descriptorFor(itemId: number, color: [number, number, number]): number | null {
    return this.descriptorForChannels(itemId, color[0], color[1], color[2]);
  }

  private entryForActor(actor: EditorActor): VoxelEntry | null {
    if (actor.transform.mode !== 1) return null;
    const descriptorId = this.descriptorFor(actor.itemId, this.resolver.colorForActor(actor));
    return descriptorId === null
      ? null
      : { cell: copyCell(actor.transform.cell), descriptorId };
  }

  private denseSourceEntry(id: number): VoxelEntry | null {
    if (!Number.isInteger(id) || id < 0 || id >= this.sourceDescriptorIds.length) return null;
    const descriptorId = this.sourceDescriptorIds[id];
    if (descriptorId === 0) return null;
    const offset = id * 3;
    return {
      cell: [this.sourceCells[offset], this.sourceCells[offset + 1], this.sourceCells[offset + 2]],
      descriptorId,
    };
  }

  private sourceEntry(id: number): VoxelEntry | null {
    return this.denseSourceEntry(id) ?? this.sparseSourceById.get(id) ?? null;
  }

  private currentEntry(id: number): VoxelEntry | null {
    const source = this.sourceEntry(id);
    if (source) {
      return this.currentSourceOverrides.has(id)
        ? this.currentSourceOverrides.get(id) ?? null
        : source;
    }
    return this.addedById.get(id) ?? null;
  }

  /** Store only the delta from source; unchanged source records allocate nothing. */
  private storeCurrent(id: number, entry: VoxelEntry | null): void {
    const source = this.sourceEntry(id);
    if (source) {
      this.addedById.delete(id);
      if (entriesEqual(source, entry)) this.currentSourceOverrides.delete(id);
      else this.currentSourceOverrides.set(id, entry);
      return;
    }
    this.currentSourceOverrides.delete(id);
    if (entry) this.addedById.set(id, entry);
    else this.addedById.delete(id);
  }

  private setEntry(entry: VoxelEntry | null, id: number, visuallyChanged: Set<string>, touchedCells: Cell[]): void {
    const previous = this.currentEntry(id);
    if (entriesEqual(previous, entry)) {
      this.storeCurrent(id, entry);
      return;
    }

    if (previous !== null && entry !== null
      && previous.cell[0] === entry.cell[0]
      && previous.cell[1] === entry.cell[1]
      && previous.cell[2] === entry.cell[2]) {
      // Every non-empty descriptor occludes. Repainting a voxel in place can
      // therefore change only its home mesh; neighbouring chunks see the same
      // solid halo cell and keep their boundary correlations. Preserve the
      // occupancy slot instead of deleting and reinserting the same owner.
      this.storeCurrent(id, entry);
      const chunk = this.chunkForCell(entry.cell, false)!;
      chunk.descriptors[localOffset(entry.cell)] = entry.descriptorId;
      visuallyChanged.add(chunkKey(chunk.coords));
      return;
    }

    if (entry) {
      if (!this.occupancy.contains(entry.cell)) {
        throw new RangeError(`Cell is outside the map grid: ${entry.cell.join(",")}`);
      }
      const occupied = this.occupancy.get(entry.cell);
      if (occupied !== null && occupied !== id) {
        throw new Error(`Voxel cell ${entry.cell.join(",")} is already owned by actor ${occupied}`);
      }
    }

    if (previous) {
      if (this.occupancy.get(previous.cell) === id) this.occupancy.delete(previous.cell);
      const chunk = this.chunkForCell(previous.cell, false);
      if (chunk) {
        const offset = localOffset(previous.cell);
        if (chunk.descriptors[offset] !== 0) {
          chunk.descriptors[offset] = 0;
          chunk.count -= 1;
          visuallyChanged.add(chunkKey(chunk.coords));
          touchedCells.push(previous.cell);
        }
      }
    }
    this.storeCurrent(id, entry);
    if (previous === null && entry !== null) this.actorCountValue += 1;
    else if (previous !== null && entry === null) this.actorCountValue -= 1;
    if (!entry) return;

    this.occupancy.set(entry.cell, id);
    const chunk = this.chunkForCell(entry.cell, true)!;
    const offset = localOffset(entry.cell);
    if (chunk.descriptors[offset] !== entry.descriptorId) {
      if (chunk.descriptors[offset] === 0) chunk.count += 1;
      chunk.descriptors[offset] = entry.descriptorId;
      visuallyChanged.add(chunkKey(chunk.coords));
      touchedCells.push(entry.cell);
    }
  }

  private finishChanges(visuallyChanged: Set<string>, touchedCells: readonly Cell[]): string[] {
    for (const key of visuallyChanged) this.chunks.get(key)!.revision += 1;
    const dirty = new Set(visuallyChanged);
    const changedBoundaryFaces = new Map<VoxelChunk, number>();
    for (const cell of touchedCells) {
      const own = chunkCoords(cell);
      const local = [cell[0] & 15, cell[1] & 15, cell[2] & 15];
      let ownChunk: VoxelChunk | undefined;
      for (let face = 0; face < NEIGHBOURS.length; face += 1) {
        const axis = Math.floor(face / 2);
        const side = face & 1;
        if ((side === 0 && local[axis] !== 0) || (side === 1 && local[axis] !== 15)) continue;
        ownChunk ??= this.chunks.get(chunkKey(own))!;
        const faceBit = 1 << face;
        const changedFaces = changedBoundaryFaces.get(ownChunk) ?? 0;
        if ((changedFaces & faceBit) === 0) {
          ownChunk.boundaryRevisions[face] += 1;
          changedBoundaryFaces.set(ownChunk, changedFaces | faceBit);
        }
        const delta = NEIGHBOURS[face];
        const adjacent: [number, number, number] = [own[0] + delta[0], own[1] + delta[1], own[2] + delta[2]];
        const adjacentKey = chunkKey(adjacent);
        if (this.chunks.has(adjacentKey)) dirty.add(adjacentKey);
      }
    }
    return [...dirty];
  }

  private loadSource(source: VoxelSourceBatch): void {
    const count = source.recordIndexes.length;
    if (source.cells.length !== count * 3 || source.itemIds.length !== count || source.colors.length !== count * 3) {
      throw new Error("Voxel source arrays have inconsistent lengths");
    }
    const origin = source.origin ?? [0, 0, 0];
    for (let index = 0; index < count; index += 1) {
      const colorOffset = index * 3;
      const descriptorId = this.descriptorForChannels(
        source.itemIds[index],
        source.colors[colorOffset],
        source.colors[colorOffset + 1],
        source.colors[colorOffset + 2],
      );
      if (descriptorId === null) continue;
      const id = source.recordIndexes[index];
      const x = origin[0] + source.cells[index * 3];
      const y = origin[1] + source.cells[index * 3 + 1];
      const z = origin[2] + source.cells[index * 3 + 2];
      if (id < this.sourceDescriptorIds.length) {
        const offset = id * 3;
        this.sourceCells[offset] = x;
        this.sourceCells[offset + 1] = y;
        this.sourceCells[offset + 2] = z;
        this.sourceDescriptorIds[id] = descriptorId;
      } else {
        this.sparseSourceById.set(id, { cell: [x, y, z], descriptorId });
      }
    }
  }

  /** Populate chunks without allocating one VoxelEntry/Cell object per source actor. */
  private initializeSourceWorld(): void {
    const insert = (id: number, cell: Cell, descriptorId: number): void => {
      if (!this.occupancy.contains(cell)) {
        throw new RangeError(`Cell is outside the map grid: ${cell.join(",")}`);
      }
      const occupied = this.occupancy.get(cell);
      if (occupied !== null && occupied !== id) {
        throw new Error(`Voxel cell ${cell.join(",")} is already owned by actor ${occupied}`);
      }
      this.occupancy.set(cell, id);
      const chunk = this.chunkForCell(cell, true)!;
      const offset = localOffset(cell);
      chunk.descriptors[offset] = descriptorId;
      chunk.count += 1;
      this.actorCountValue += 1;
    };

    const cell: Cell = [0, 0, 0];
    for (let id = 0; id < this.sourceDescriptorIds.length; id += 1) {
      const descriptorId = this.sourceDescriptorIds[id];
      if (descriptorId === 0) continue;
      const offset = id * 3;
      cell[0] = this.sourceCells[offset];
      cell[1] = this.sourceCells[offset + 1];
      cell[2] = this.sourceCells[offset + 2];
      insert(id, cell, descriptorId);
    }
    for (const [id, entry] of this.sparseSourceById) insert(id, entry.cell, entry.descriptorId);
    for (const chunk of this.chunks.values()) chunk.revision = 1;
  }

  /** Rebase current voxel ownership from source plus the model's sparse overlay. */
  resetEdits(overlayActors: readonly EditorActor[], hiddenSourceRecords: Iterable<number>): string[] {
    const visuallyChanged = new Set<string>();
    const touched: Cell[] = [];
    for (const id of [...this.currentSourceOverrides.keys()]) {
      this.setEntry(this.sourceEntry(id), id, visuallyChanged, touched);
    }
    for (const id of [...this.addedById.keys()]) this.setEntry(null, id, visuallyChanged, touched);
    for (const id of hiddenSourceRecords) this.setEntry(null, id, visuallyChanged, touched);
    for (const actor of overlayActors) this.setEntry(this.entryForActor(actor), actor.id, visuallyChanged, touched);
    return this.finishChanges(visuallyChanged, touched);
  }

  /** Apply final actor states as one revision step and return boundary-related dirty chunks. */
  applyChanges(changes: readonly ActorRenderChange[]): string[] {
    const visuallyChanged = new Set<string>();
    const touched: Cell[] = [];
    for (const change of changes) {
      let entry: VoxelEntry | null = null;
      if (change.after.kind === "source") entry = this.sourceEntry(change.id);
      else {
        const actor = stateActor(change.after);
        if (actor) entry = this.entryForActor(actor);
      }
      this.setEntry(entry, change.id, visuallyChanged, touched);
    }
    return this.finishChanges(visuallyChanged, touched);
  }

  private revisionsFor(chunk: VoxelChunk): HaloRevisionVector {
    return NEIGHBOURS.map((delta, face) => {
      const coords = [
        chunk.coords[0] + delta[0],
        chunk.coords[1] + delta[1],
        chunk.coords[2] + delta[2],
      ];
      return this.chunks.get(chunkKey(coords))?.boundaryRevisions[face ^ 1] ?? 0;
    }) as unknown as HaloRevisionVector;
  }

  /** Build the exact 16-cube home snapshot plus its one-cell halo. */
  meshJob(key: string): VoxelChunkJob | null {
    const chunk = this.chunks.get(key);
    if (!chunk) return null;
    const haloSize = VOXEL_CHUNK_SIZE + 2;
    const halo = new Uint16Array(haloSize ** 3);
    const base: [number, number, number] = [
      chunk.coords[0] * VOXEL_CHUNK_SIZE,
      chunk.coords[1] * VOXEL_CHUNK_SIZE,
      chunk.coords[2] * VOXEL_CHUNK_SIZE,
    ];
    const globalDescriptors = [0];
    const localByGlobal = new Map<number, number>([[0, 0]]);
    const surrounding = new Array<VoxelChunk | undefined>(27);
    for (let z = -1; z <= 1; z += 1) {
      for (let y = -1; y <= 1; y += 1) {
        for (let x = -1; x <= 1; x += 1) {
          const surroundingOffset = ((z + 1) * 3 + (y + 1)) * 3 + x + 1;
          surrounding[surroundingOffset] = this.chunks.get(chunkKey([
            chunk.coords[0] + x,
            chunk.coords[1] + y,
            chunk.coords[2] + z,
          ]));
        }
      }
    }
    let offset = 0;
    for (let z = -1; z <= VOXEL_CHUNK_SIZE; z += 1) {
      for (let y = -1; y <= VOXEL_CHUNK_SIZE; y += 1) {
        for (let x = -1; x <= VOXEL_CHUNK_SIZE; x += 1) {
          const chunkX = x < 0 ? 0 : x >= VOXEL_CHUNK_SIZE ? 2 : 1;
          const chunkY = y < 0 ? 0 : y >= VOXEL_CHUNK_SIZE ? 2 : 1;
          const chunkZ = z < 0 ? 0 : z >= VOXEL_CHUNK_SIZE ? 2 : 1;
          const sourceChunk = surrounding[(chunkZ * 3 + chunkY) * 3 + chunkX];
          const sourceOffset = (((z & 15) * VOXEL_CHUNK_SIZE + (y & 15)) * VOXEL_CHUNK_SIZE) + (x & 15);
          const globalDescriptor = sourceChunk?.descriptors[sourceOffset] ?? 0;
          let localDescriptor = localByGlobal.get(globalDescriptor);
          if (localDescriptor === undefined) {
            localDescriptor = globalDescriptors.length;
            globalDescriptors.push(globalDescriptor);
            localByGlobal.set(globalDescriptor, localDescriptor);
          }
          halo[offset++] = localDescriptor;
        }
      }
    }
    const descriptorOcclusion = new Uint8Array(globalDescriptors.length);
    const descriptorFaces = new Uint32Array(globalDescriptors.length * 6);
    for (let localDescriptor = 0; localDescriptor < globalDescriptors.length; localDescriptor += 1) {
      const descriptor = this.descriptors[globalDescriptors[localDescriptor]];
      descriptorOcclusion[localDescriptor] = descriptor.occludes ? 1 : 0;
      descriptorFaces.set(descriptor.faces, localDescriptor * 6);
    }
    return {
      key,
      origin: [-base[0], base[2], -base[1]],
      job: {
        chunkKey: key,
        chunkRevision: chunk.revision,
        haloRevisions: this.revisionsFor(chunk),
        snapshot: {
          size: [VOXEL_CHUNK_SIZE, VOXEL_CHUNK_SIZE, VOXEL_CHUNK_SIZE],
          halo,
          descriptorOcclusion,
          descriptorFaces,
        },
      },
    };
  }

  correlationIsCurrent(correlation: VoxelMeshCorrelation): boolean {
    const chunk = this.chunks.get(correlation.chunkKey);
    if (!chunk || chunk.revision !== correlation.chunkRevision) return false;
    const halo = this.revisionsFor(chunk);
    return halo.every((revision, index) => revision === correlation.haloRevisions[index]);
  }

  surfaceFor(mergeKey: number): VoxelSurfaceRef {
    const surface = this.surfaceByMergeKey.get(mergeKey);
    if (!surface) throw new Error(`Unknown voxel merge key ${mergeKey}`);
    return surface;
  }

  cellOf(id: number): Cell | null {
    const cell = this.currentEntry(id)?.cell;
    return cell ? copyCell(cell) : null;
  }

  get initialChunkKeys(): string[] {
    return [...this.chunks].filter(([, chunk]) => chunk.count > 0).map(([key]) => key);
  }

  get actorCount(): number { return this.actorCountValue; }
  get chunkCount(): number { return this.chunks.size; }
  get descriptorCount(): number { return this.descriptors.length - 1; }
}
