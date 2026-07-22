const assetChunkBytes = 1_900_000;

function splitChunks(bytes) {
  const source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const chunks = [];
  for (let offset = 0; offset < source.byteLength; offset += assetChunkBytes) {
    chunks.push(source.slice(offset, offset + assetChunkBytes));
  }
  return chunks;
}

function joinChunks(chunks) {
  const parts = chunks.map((chunk) => chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
  const joined = new Uint8Array(parts.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of parts) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

function referencedAssetFilenames(state) {
  const urls = [state?.scene?.mapUrl, ...(state?.tokens || []).map((item) => item.imageUrl), ...(state?.characters || []).map((item) => item.portraitUrl)];
  return new Set(urls.filter((url) => String(url || "").startsWith("/uploads/")).map((url) => String(url).split("/").at(-1)));
}

export { joinChunks, referencedAssetFilenames, splitChunks };
