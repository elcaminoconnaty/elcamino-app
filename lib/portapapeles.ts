/**
 * Copiar después de una acción de servidor: Safari rechaza `writeText` si ya no está "en el
 * clic". Con un `ClipboardItem` que recibe la promesa, el permiso se toma en el clic.
 */
export async function copiarTexto(texto: Promise<string>) {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": texto.then((t) => new Blob([t], { type: "text/plain" })) })]);
  } else {
    await navigator.clipboard.writeText(await texto);
  }
}
