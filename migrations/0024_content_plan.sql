CREATE TABLE content_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_id TEXT NOT NULL UNIQUE CHECK (
    length(content_id) BETWEEN 1 AND 120 AND content_id NOT GLOB '*[^a-z0-9-]*'
    AND content_id NOT GLOB '-*' AND content_id NOT GLOB '*-' AND content_id NOT GLOB '*--*'
  ),
  short TEXT NOT NULL CHECK (length(trim(short)) BETWEEN 1 AND 100),
  en TEXT NOT NULL CHECK (json_valid(en) AND json_type(en) = 'object'
    AND coalesce(json_type(en, '$.name'), '') = 'text' AND length(trim(json_extract(en, '$.name'))) BETWEEN 1 AND 100
    AND coalesce(json_type(en, '$.description'), '') = 'text' AND length(trim(json_extract(en, '$.description'))) BETWEEN 1 AND 1000),
  th TEXT NOT NULL CHECK (json_valid(th) AND json_type(th) = 'object'
    AND coalesce(json_type(th, '$.name'), '') = 'text' AND length(trim(json_extract(th, '$.name'))) BETWEEN 1 AND 100
    AND coalesce(json_type(th, '$.description'), '') = 'text' AND length(trim(json_extract(th, '$.description'))) BETWEEN 1 AND 1000),
  begin_per_week INTEGER NOT NULL CHECK (begin_per_week BETWEEN 0 AND 2147483647),
  target_per_week INTEGER NOT NULL CHECK (target_per_week BETWEEN 0 AND 2147483647),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 2147483647),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT
) STRICT;

CREATE INDEX idx_content_categories_active ON content_categories (sort_order, id) WHERE deleted_at IS NULL;

CREATE TABLE content_subcategories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_id TEXT NOT NULL REFERENCES content_categories(content_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  sub_category_id TEXT NOT NULL CHECK (
    length(sub_category_id) BETWEEN 1 AND 120 AND sub_category_id NOT GLOB '*[^a-z0-9-]*'
    AND sub_category_id NOT GLOB '-*' AND sub_category_id NOT GLOB '*-' AND sub_category_id NOT GLOB '*--*'
  ),
  sub_category TEXT NOT NULL CHECK (length(trim(sub_category)) BETWEEN 1 AND 100),
  description_en TEXT NOT NULL CHECK (length(trim(description_en)) BETWEEN 1 AND 1000),
  description_th TEXT NOT NULL CHECK (length(trim(description_th)) BETWEEN 1 AND 1000),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 2147483647),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  deleted_at TEXT,
  UNIQUE (content_id, sub_category_id)
) STRICT;

CREATE UNIQUE INDEX idx_content_subcategories_active_label
  ON content_subcategories (content_id, sub_category COLLATE NOCASE) WHERE deleted_at IS NULL;

CREATE TABLE content_schedule (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL CHECK (day IN ('mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun')),
  time TEXT NOT NULL CHECK (time GLOB '[0-2][0-9]:[0-5][0-9]' AND time < '24:00'),
  content_id TEXT NOT NULL REFERENCES content_categories(content_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (day, time)
) STRICT;

CREATE INDEX idx_content_schedule_category ON content_schedule (content_id);

-- Keep schedule versions unique even when a hard-deleted slot is recreated.
CREATE TABLE content_schedule_revision (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991)
) STRICT;

CREATE TRIGGER content_categories_immutable_ids
BEFORE UPDATE ON content_categories
WHEN NEW.id <> OLD.id OR NEW.content_id <> OLD.content_id
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_ID_IMMUTABLE');
END;

CREATE TRIGGER content_subcategories_immutable_ids
BEFORE UPDATE ON content_subcategories
WHEN NEW.id <> OLD.id OR NEW.content_id <> OLD.content_id OR NEW.sub_category_id <> OLD.sub_category_id
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_ID_IMMUTABLE');
END;

CREATE TRIGGER content_schedule_immutable_ids
BEFORE UPDATE ON content_schedule
WHEN NEW.id <> OLD.id OR NEW.day <> OLD.day OR NEW.time <> OLD.time
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_ID_IMMUTABLE');
END;

CREATE TRIGGER content_categories_in_use
BEFORE UPDATE OF deleted_at ON content_categories
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND (
  EXISTS (SELECT 1 FROM content_subcategories WHERE content_id = OLD.content_id AND deleted_at IS NULL)
  OR EXISTS (SELECT 1 FROM content_schedule WHERE content_id = OLD.content_id)
)
BEGIN
  SELECT RAISE(ABORT, 'CONTENT_CATEGORY_IN_USE');
END;

CREATE TRIGGER content_subcategories_active_parent_insert
BEFORE INSERT ON content_subcategories
WHEN NEW.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY');
END;

CREATE TRIGGER content_subcategories_active_parent_update
BEFORE UPDATE ON content_subcategories
WHEN NEW.deleted_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY');
END;

CREATE TRIGGER content_schedule_active_parent_insert
BEFORE INSERT ON content_schedule
WHEN NOT EXISTS (SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY');
END;

CREATE TRIGGER content_schedule_active_parent_update
BEFORE UPDATE ON content_schedule
WHEN NOT EXISTS (SELECT 1 FROM content_categories WHERE content_id = NEW.content_id AND deleted_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'INVALID_CONTENT_CATEGORY');
END;

INSERT INTO content_categories (content_id, short, en, th, begin_per_week, target_per_week, sort_order) VALUES
  ('life', 'Life', json_object('name', 'Life & Society', 'description', 'The familiar stories we already cover — economy, careers, family, education, inequality, politics, and the struggle for a better life.'),
    json_object('name', 'ชีวิตและสังคม', 'description', 'เรื่องราวแบบเดิมที่เราทำอยู่ เศรษฐกิจ อาชีพ ครอบครัว การศึกษา ความเหลื่อมล้ำ การเมือง และการต่อสู้ชีวิต'), 4, 7, 1),
  ('love', 'Love', json_object('name', 'Love & Relationships', 'description', 'Love at every age — first love, life as a couple, love that succeeds, partings, and finding each other again.'),
    json_object('name', 'ความรักและความสัมพันธ์', 'description', 'ความรักทุกช่วงวัย รักครั้งแรก ชีวิตคู่ ความรักที่สมหวัง การจากลา และการกลับมาพบกัน'), 3, 4, 2),
  ('entertainment', 'Entertainment', json_object('name', 'Entertainment & Celebrity', 'description', 'Entertainment and celebrities — actors, singers, models, net idols, influencers, cheerleaders, fashion, and the lives behind success.'),
    json_object('name', 'Entertainment', 'description', 'บันเทิงและคนดัง,ดารา นักร้อง นางแบบ นายแบบ เน็ตไอดอล Influencer เชียร์ลีดเดอร์ แฟชั่น และชีวิตเบื้องหลังความสำเร็จ'), 2, 3, 3),
  ('tech', 'Tech', json_object('name', 'Technology & Future', 'description', 'AI, robots, electric vehicles, space, science, innovation, the changing world of work, and how people adapt.'),
    json_object('name', 'เทคโนโลยีและอนาคต', 'description', 'AI หุ่นยนต์ รถยนต์ไฟฟ้า อวกาศ วิทยาศาสตร์ นวัตกรรม การเปลี่ยนแปลงของอาชีพ และการปรับตัวของมนุษย์'), 1, 2, 4),
  ('wellness', 'Wellness', json_object('name', 'Health & Wellness', 'description', 'Care for older people, mental health, exercise, yoga, self-care, and living life well.'),
    json_object('name', 'สุขภาพและคุณภาพชีวิต', 'description', 'การดูแลผู้สูงอายุ สุขภาพจิต การออกกำลังกาย โยคะ การดูแลตัวเอง และการใช้ชีวิตอย่างมีความสุข'), 1, 2, 5),
  ('sports', 'Sports', json_object('name', 'Sports & Achievement', 'description', 'Athletes, competition, dreams, determination, teamwork, and overcoming personal limits.'),
    json_object('name', 'กีฬาและความสำเร็จ', 'description', 'นักกีฬา การแข่งขัน ความฝัน ความพยายาม การทำงานเป็นทีม และการเอาชนะข้อจำกัดของตนเอง'), 1, 1, 6),
  ('culture', 'Culture', json_object('name', 'Culture & Lifestyle', 'description', 'Thai and Lanna culture, food, travel, fashion, art, traditions, and the beauty of everyday life.'),
    json_object('name', 'วัฒนธรรมและวิถีชีวิต', 'description', 'วัฒนธรรมไทยและล้านนา อาหาร การท่องเที่ยว แฟชั่น ศิลปะ ประเพณี และความงดงามของชีวิต'), 1, 1, 7),
  ('happiness', 'Happiness', json_object('name', 'Happiness & Comedy', 'description', 'Heartwarming and funny stories, kindness, friendship, everyday life, and moments that make viewers smile.'),
    json_object('name', 'ความสุขและความสนุกสนาน', 'description', 'เรื่องราวน่ารัก ตลก อบอุ่น มิตรภาพ เหตุการณ์ในชีวิตประจำวัน และเรื่องราวที่ทำให้ผู้ชมยิ้มได้'), 1, 1, 8);

INSERT INTO content_subcategories (content_id, sub_category_id, sub_category, description_en, description_th, sort_order) VALUES
  ('entertainment', 'actress-actor', 'Actress & Actor', 'The lives of actors, actresses, and the entertainment industry.', 'ชีวิตดารา นักแสดง และวงการบันเทิง', 1),
  ('entertainment', 'music-idol', 'Music Idol', 'Singers, artists, and the dream of the stage.', 'นักร้อง ศิลปิน และความฝันบนเวที', 2),
  ('entertainment', 'influencer-net-idol', 'Influencer & Net Idol', 'Fashion, online life, and showing your true self.', 'แฟชั่น ชีวิตออนไลน์ และตัวตนที่แท้จริง', 3),
  ('entertainment', 'cheerleader-dancer', 'Cheerleader & Dancer', 'Bright energy, confidence, and performance.', 'ความสดใส ความมั่นใจ และการแสดง', 4),
  ('entertainment', 'fashion-model', 'Fashion & Model', 'Beauty, presence, and following a dream.', 'ความงาม บุคลิกภาพ และการเดินตามความฝัน', 5),
  ('entertainment', 'male-idol', 'Male Idol', 'Charming male characters.', 'ตัวละครชายที่มีเสน่ห์', 6);

INSERT INTO content_schedule (day, time, content_id, version) VALUES
  ('mon', '06:00', 'tech', 1), ('tue', '06:00', 'wellness', 2), ('wed', '06:00', 'life', 3),
  ('thu', '06:00', 'tech', 4), ('fri', '06:00', 'wellness', 5), ('sat', '06:00', 'culture', 6), ('sun', '06:00', 'sports', 7),
  ('mon', '12:00', 'life', 8), ('tue', '12:00', 'love', 9), ('wed', '12:00', 'entertainment', 10),
  ('thu', '12:00', 'love', 11), ('fri', '12:00', 'life', 12), ('sat', '12:00', 'happiness', 13), ('sun', '12:00', 'life', 14),
  ('mon', '19:00', 'entertainment', 15), ('tue', '19:00', 'life', 16), ('wed', '19:00', 'love', 17),
  ('thu', '19:00', 'life', 18), ('fri', '19:00', 'entertainment', 19), ('sat', '19:00', 'life', 20), ('sun', '19:00', 'love', 21);

INSERT INTO content_schedule_revision (id, version) SELECT 1, max(version) FROM content_schedule;
