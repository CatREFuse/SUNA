export const previewRequested=new URLSearchParams(location.search).has('preview')
export const designPreview=import.meta.env.DEV && previewRequested
