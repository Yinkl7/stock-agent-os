// Preserve the public entry point while keeping each responsibility in its own module.
export { AnnouncementReadError, type AnnouncementArticle, type AnnouncementQuery } from './announcements/types.js';
export { AnnouncementReader } from './announcements/reader.js';
export { answerAnnouncements, type AnnouncementSummarizer } from './announcements/query.js';
