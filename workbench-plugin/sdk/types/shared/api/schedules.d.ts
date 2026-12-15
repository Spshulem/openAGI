import type { Job, Schedule } from '../types';
/** Scheduled agent runs and the long jobs agents start. */
export interface SchedulesApi {
    /** An owner's enabled schedules whose next_run_at is at or before `now` (ISO). */
    listDue(ownerId: string, now: string): Promise<Schedule[]>;
    /** One of an owner's schedules, as a list (empty when it isn't theirs or doesn't exist). */
    listOwnedById(ownerId: string, id: string): Promise<Schedule[]>;
    /**
     * Move a schedule's next_run_at to `next`. With `dueBy`, only while it is still due (next_run_at
     * at or before `dueBy`), so two ticks can't both claim it. True when a row was updated.
     */
    claim(id: string, next: string, dueBy?: string): Promise<boolean>;
    /** Record a run: when it started and its session. */
    setLastRun(id: string, at: string, sessionId: string): Promise<void>;
    /** A schedule, every column; null when not found. */
    find(id: string): Promise<Schedule | null>;
    /** The process ids of a person's running jobs (only pid; null when it has none). */
    listRunningJobPids(ownerId: string): Promise<(number | null)[]>;
    /** A bench's schedules, oldest first. */
    listForBench(benchId: string): Promise<Schedule[]>;
    /** Make a schedule. */
    create(row: Pick<Schedule, 'bench_id' | 'owner_id' | 'title' | 'prompt' | 'every_minutes' | 'next_run_at'>): Promise<void>;
    /** Change a schedule's fields. */
    update(id: string, patch: Partial<Pick<Schedule, 'title' | 'prompt' | 'every_minutes' | 'enabled' | 'next_run_at'>>): Promise<void>;
    /** Delete a schedule. */
    delete(id: string): Promise<void>;
    /** An item's jobs: the running ones and those started in the last day, newest first. */
    listRecentJobs(itemId: string): Promise<Job[]>;
    /** A session's latest jobs, newest started first, at most 20. */
    listRecentJobsForSession(sessionId: string): Promise<Job[]>;
    /** Record a background job; returns the new row. */
    createJob(row: Pick<Job, 'session_id' | 'item_id' | 'owner_id' | 'label' | 'command'>): Promise<Job>;
    /** Change a job's fields; returns the updated row. Throws when not found. */
    updateJobReturning(id: string, patch: Partial<Omit<Job, 'id'>>): Promise<Job>;
    /** Change a job's fields. */
    updateJob(id: string, patch: Partial<Omit<Job, 'id'> & {
        updated_at: string;
    }>): Promise<void>;
    /** A person's running jobs (every column), unordered. */
    listRunningJobs(ownerId: string): Promise<Job[]>;
    /** Change a job's fields only while it is still running. */
    updateRunningJob(id: string, patch: Partial<Omit<Job, 'id'> & {
        updated_at: string;
    }>): Promise<void>;
    /**
     * Change a job's fields only while it is still running; returns the ids of the rows changed
     * (empty when another window finished it first).
     */
    claimRunningJob(id: string, patch: Partial<Omit<Job, 'id'> & {
        updated_at: string;
    }>): Promise<string[]>;
}
