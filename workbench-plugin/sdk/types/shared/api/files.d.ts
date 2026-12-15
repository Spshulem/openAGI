/** Uploaded files and images (storage). */
export interface FilesApi {
    /** Upload an image posted on a timeline to the public `timeline` bucket, at `key`. */
    uploadTimelineImage(key: string, body: Blob | ArrayBuffer | Uint8Array, contentType: string): Promise<void>;
    /** The public URL of an image in the `timeline` bucket (no request; doesn't check it exists). */
    timelineImageUrl(key: string): string;
    /** Upload a file to the private `files` bucket, at `path`. */
    upload(path: string, body: Blob | ArrayBuffer | Uint8Array, contentType?: string): Promise<void>;
    /**
     * A signed URL for a file in the `files` bucket, valid for `expiresIn` seconds. With
     * `download`, the URL downloads the file under that name instead of showing it.
     */
    signedUrl(path: string, expiresIn: number, download?: string): Promise<string>;
    /** Download a file from the `files` bucket; null when the backend sends no data. */
    download(path: string): Promise<ArrayBuffer | null>;
}
