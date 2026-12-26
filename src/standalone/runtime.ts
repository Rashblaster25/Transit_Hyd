import type { z } from "zod";

/**
 * Small browser-local runtime for the standalone build.
 *
 * The journey-planning engine in actions.ts was originally written against
 * a tiny action/database interface. This file provides that interface with
 * no server: actions run in the page, and saved places / recent journeys
 * persist only in this browser's localStorage.
 */

export interface SavedPlaceRow {
  id: number;
  label: string;
  query: string;
  lat: number | null;
  lon: number | null;
  createdAt: string;
}

export interface RecentJourneyRow {
  id: number;
  fromLabel: string;
  fromQuery: string;
  toLabel: string;
  toQuery: string;
  createdAt: string;
}

type TableName = "savedPlaces" | "recentJourneys";
type AnyRow = SavedPlaceRow | RecentJourneyRow;

interface Column<Row extends AnyRow> {
  table: TableName;
  key: Extract<keyof Row, string>;
}

export interface TableDescriptor<Row extends AnyRow> {
  name: TableName;
  id: Column<Row>;
  query: Column<Row>;
}

function table<Row extends AnyRow>(name: TableName): TableDescriptor<Row> {
  return {
    name,
    id: { table: name, key: "id" as Extract<keyof Row, string> },
    // Only savedPlaces actually queries by `query`; recentJourneys carries
    // the same descriptor shape so the tiny local query builder stays simple.
    query: { table: name, key: "query" as Extract<keyof Row, string> },
  };
}

export const schema = {
  savedPlaces: table<SavedPlaceRow>("savedPlaces"),
  recentJourneys: table<RecentJourneyRow>("recentJourneys"),
};

interface WhereClause {
  key: string;
  value: unknown;
}

interface OrderClause {
  key: string;
  direction: 1 | -1;
}

export function eq<Row extends AnyRow>(column: Column<Row>, value: unknown): WhereClause {
  return { key: column.key, value };
}

export function desc<Row extends AnyRow>(column: Column<Row>): OrderClause {
  return { key: column.key, direction: -1 };
}

interface StoredData {
  savedPlaces: SavedPlaceRow[];
  recentJourneys: RecentJourneyRow[];
  nextSavedPlaceId: number;
  nextRecentJourneyId: number;
}

const STORAGE_KEY = "hyderabad-bus-navigator:data:v1";
let memoryFallback: StoredData | null = null;

function emptyData(): StoredData {
  return {
    savedPlaces: [],
    recentJourneys: [],
    nextSavedPlaceId: 1,
    nextRecentJourneyId: 1,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readData(): StoredData {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return memoryFallback ?? emptyData();
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return emptyData();

    const savedPlaces = Array.isArray(parsed.savedPlaces)
      ? parsed.savedPlaces.filter(
          (row): row is SavedPlaceRow =>
            isRecord(row) &&
            typeof row.id === "number" &&
            typeof row.label === "string" &&
            typeof row.query === "string",
        )
      : [];
    const recentJourneys = Array.isArray(parsed.recentJourneys)
      ? parsed.recentJourneys.filter(
          (row): row is RecentJourneyRow =>
            isRecord(row) &&
            typeof row.id === "number" &&
            typeof row.fromLabel === "string" &&
            typeof row.fromQuery === "string" &&
            typeof row.toLabel === "string" &&
            typeof row.toQuery === "string",
        )
      : [];

    return {
      savedPlaces,
      recentJourneys,
      nextSavedPlaceId:
        typeof parsed.nextSavedPlaceId === "number"
          ? parsed.nextSavedPlaceId
          : Math.max(0, ...savedPlaces.map((row) => row.id)) + 1,
      nextRecentJourneyId:
        typeof parsed.nextRecentJourneyId === "number"
          ? parsed.nextRecentJourneyId
          : Math.max(0, ...recentJourneys.map((row) => row.id)) + 1,
    };
  } catch {
    return memoryFallback ?? emptyData();
  }
}

function writeData(data: StoredData): void {
  memoryFallback = data;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Private browsing / storage quotas can make localStorage unavailable.
    // The in-memory copy above still keeps the current session working.
  }
}

function rowsFor(data: StoredData, tableName: TableName): AnyRow[] {
  return tableName === "savedPlaces" ? data.savedPlaces : data.recentJourneys;
}

class SelectQuery<Row extends AnyRow> implements PromiseLike<Row[]> {
  private whereClause: WhereClause | null = null;
  private orderClause: OrderClause | null = null;
  private limitCount: number | null = null;

  constructor(private readonly tableName: TableName) {}

  where(clause: WhereClause): this {
    this.whereClause = clause;
    return this;
  }

  orderBy(clause: OrderClause): this {
    this.orderClause = clause;
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  private execute(): Row[] {
    const data = readData();
    let rows = [...rowsFor(data, this.tableName)] as Row[];

    if (this.whereClause) {
      const { key, value } = this.whereClause;
      rows = rows.filter((row) => (row as unknown as Record<string, unknown>)[key] === value);
    }
    if (this.orderClause) {
      const { key, direction } = this.orderClause;
      rows.sort((a, b) => {
        const av = (a as unknown as Record<string, unknown>)[key];
        const bv = (b as unknown as Record<string, unknown>)[key];
        if (typeof av === "number" && typeof bv === "number") return (av - bv) * direction;
        return String(av ?? "").localeCompare(String(bv ?? "")) * direction;
      });
    }
    if (this.limitCount !== null) rows = rows.slice(0, this.limitCount);
    return rows.map((row) => ({ ...row }));
  }

  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onfulfilled, onrejected);
  }
}

class InsertQuery<Row extends AnyRow> implements PromiseLike<Row[]> {
  private inserted: Row[] | null = null;

  constructor(
    private readonly tableName: TableName,
    private readonly valuesToInsert: Record<string, unknown>,
  ) {}

  private execute(): Row[] {
    if (this.inserted) return this.inserted;
    const data = readData();
    const id =
      this.tableName === "savedPlaces" ? data.nextSavedPlaceId++ : data.nextRecentJourneyId++;
    const row = {
      ...this.valuesToInsert,
      id,
      createdAt: new Date().toISOString(),
    } as unknown as Row;
    rowsFor(data, this.tableName).push(row);
    writeData(data);
    this.inserted = [{ ...row }];
    return this.inserted;
  }

  returning(): Promise<Row[]> {
    return Promise.resolve().then(() => this.execute());
  }

  then<TResult1 = Row[], TResult2 = never>(
    onfulfilled?: ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onfulfilled, onrejected);
  }
}

class DeleteQuery implements PromiseLike<void> {
  private whereClause: WhereClause | null = null;
  private executed = false;

  constructor(private readonly tableName: TableName) {}

  where(clause: WhereClause): this {
    this.whereClause = clause;
    return this;
  }

  private execute(): void {
    if (this.executed) return;
    this.executed = true;
    const data = readData();
    if (!this.whereClause) {
      if (this.tableName === "savedPlaces") data.savedPlaces = [];
      else data.recentJourneys = [];
    } else {
      const { key, value } = this.whereClause;
      const keep = (row: AnyRow) =>
        (row as unknown as Record<string, unknown>)[key] !== value;
      if (this.tableName === "savedPlaces") data.savedPlaces = data.savedPlaces.filter(keep);
      else data.recentJourneys = data.recentJourneys.filter(keep);
    }
    writeData(data);
  }

  then<TResult1 = void, TResult2 = never>(
    onfulfilled?: ((value: void) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve()
      .then(() => this.execute())
      .then(onfulfilled, onrejected);
  }
}

export class LocalDb {
  select() {
    return {
      from: <Row extends AnyRow>(tableDescriptor: TableDescriptor<Row>) =>
        new SelectQuery<Row>(tableDescriptor.name),
    };
  }

  insert<Row extends AnyRow>(tableDescriptor: TableDescriptor<Row>) {
    return {
      values: (values: Record<string, unknown>) =>
        new InsertQuery<Row>(tableDescriptor.name, values),
    };
  }

  delete<Row extends AnyRow>(tableDescriptor: TableDescriptor<Row>): DeleteQuery {
    return new DeleteQuery(tableDescriptor.name);
  }
}

export interface LocalActionContext {
  db<T = unknown>(): LocalDb;
  invalidateQueries(): void;
}

export function createLocalContext(): LocalActionContext {
  return {
    db: () => new LocalDb(),
    // React Query invalidation is handled by the UI mutations themselves.
    invalidateQueries: () => undefined,
  };
}

export interface ActionDefinition<Request, Response> {
  description: string;
  request: z.ZodType<Request>;
  response: z.ZodType<Response>;
  handler: (ctx: LocalActionContext, args: Request) => Promise<Response> | Response;
}

export function defineAction<Request, Response>(
  definition: ActionDefinition<Request, Response>,
): ActionDefinition<Request, Response> {
  return definition;
}
