const MAX_PROMPT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROMPT_TEXT_CHARS = 24000;

const TEXT_EXTENSIONS = new Set([
    "txt", "md", "markdown", "mdx", "html", "htm", "css", "js", "jsx", "ts", "tsx",
    "json", "jsonl", "xml", "svg", "yaml", "yml", "toml", "ini", "csv", "tsv",
    "py", "java", "kt", "kts", "dart", "go", "rs", "c", "h", "cpp", "hpp",
    "sh", "bash", "sql", "graphql", "vue", "svelte", "php", "rb", "swift",
]);

export type ChatFileText = {
    text: string;
    isHtml: boolean;
    truncated: boolean;
};

function xmlText(xml: string): string {
    if (typeof DOMParser === "undefined") return xml.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    return Array.from(doc.getElementsByTagName("*"))
        .filter(node => node.localName === "t" || node.localName === "v")
        .map(node => node.textContent || "")
        .filter(Boolean)
        .join(" ");
}

async function extractOfficeText(file: File, extension: string): Promise<string> {
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(file);
    const targets = Object.keys(zip.files).filter(name => {
        if (extension === "docx") return name === "word/document.xml";
        if (extension === "pptx") return /^ppt\/slides\/slide\d+\.xml$/.test(name);
        if (extension === "xlsx") return name === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(name);
        return false;
    }).sort();
    const parts: string[] = [];
    for (const name of targets) {
        const xml = await zip.files[name].async("text");
        const text = xmlText(xml);
        if (text) parts.push(text);
    }
    return parts.join("\n");
}

/** Extract text locally for prompt context. Binary files remain attached and downloadable. */
export async function extractChatFileText(file: File): Promise<ChatFileText> {
    const extension = file.name.split(".").pop()?.toLowerCase() || "";
    const isHtml = extension === "html" || extension === "htm";
    if (file.size > MAX_PROMPT_FILE_BYTES) return { text: "", isHtml, truncated: false };

    let raw = "";
    if (["docx", "pptx", "xlsx"].includes(extension)) {
        try {
            raw = await extractOfficeText(file, extension);
        } catch {
            return { text: "", isHtml, truncated: false };
        }
    } else {
        const looksTextual = TEXT_EXTENSIONS.has(extension)
            || file.type.startsWith("text/")
            || /json|xml|javascript|typescript|yaml|csv/.test(file.type);
        if (!looksTextual) return { text: "", isHtml, truncated: false };
        raw = await file.text();
    }
    const text = raw.slice(0, MAX_PROMPT_TEXT_CHARS);
    return { text, isHtml, truncated: raw.length > text.length };
}

export function buildChatFilePrompt(name: string, size: number, extracted: ChatFileText): string {
    const sizeLabel = size < 1024 ? `${size} B` : size < 1024 * 1024
        ? `${(size / 1024).toFixed(1)} KB`
        : `${(size / 1024 / 1024).toFixed(2)} MB`;
    const lines = [
        `[用户发送文件]`,
        `文件名：${name}`,
        `文件大小：${sizeLabel}`,
        extracted.text
            ? `以下是文件原文，请以这份文件为基础进行阅读、分析和修改。不要只给建议；用户要求修改时，应生成修改后的完整文件。

<attached_file name="${name.replace(/[<>"]/g, "")}">
${extracted.text}
</attached_file>${extracted.truncated ? "
[文件文本过长，以上为前 24000 个字符]" : ""}`
            : "当前格式未提取文本内容。请先告知用户需要可读取的文本格式，或使用支持该格式的文件解析能力；不要假装已经读过文件。",
    ];
    return lines.join("\n");
}
