// Ядро агента: цикл с инструментами, контекст (сжатие, сворачивание, архив), память проекта.
export { ChatArchive } from './archive.js';
export { BaseAgent, contextNote, guardLimitAnswer } from './base-agent.js';
export { ChatAgent, DEFAULT_PROMPT } from './chat-agent.js';
export { ARG_MAX_CHARS, KEEP_ARGS, STUB_PREFIX, compact } from './compactor.js';
export { ChatFolder, MARKER, STEPS_MARKER } from './folder.js';
export { ProjectMemory } from './project-memory.js';
export { DESCRIPTION_MAX_CHARS, VISION_PROMPT, describeImage, imagesNote, withImages } from './vision.js';
