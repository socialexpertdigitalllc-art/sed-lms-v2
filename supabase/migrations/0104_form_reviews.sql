-- 0104_form_reviews.sql — customer reviews from client websites, published on approval.
-- ADDITIVE ONLY (shared prod DB ikuvbxjkoojtgekapbul): five nullable columns and one
-- partial index on form_submissions. No drops, no type changes, safe to re-run.
-- Apply BEFORE the code deploy: the submit route writes review_status.
--
-- A client site's review form sends the reserved field form_kind=review. The submit
-- route stores that submission like any other, plus review_status = 'pending'. The
-- notification email carries Publish / Don't publish links (signed, no login,
-- lib/forms/review.ts); staff can decide in the Forms inbox too. Published, non-spam
-- reviews are served read-only by GET /api/forms/reviews?key=<access_key>, which the
-- client's site renders on its testimonials page.
--
-- payload stays exactly what the customer sent. review_text is the published wording
-- when staff fix a typo (null = the submitted text). Nothing else about a review is
-- ever edited.

alter table public.form_submissions
  add column if not exists review_status text
    check (review_status is null or review_status in ('pending', 'published', 'declined')),
  add column if not exists review_text text,
  add column if not exists review_decided_at timestamptz,
  add column if not exists review_decided_via text
    check (review_decided_via is null or review_decided_via in ('email', 'lms')),
  add column if not exists review_decided_by uuid references public.profiles(id) on delete set null;

-- The public feed: one endpoint's published reviews, newest decision first.
create index if not exists form_submissions_published_reviews_idx
  on public.form_submissions (endpoint_id, review_decided_at desc)
  where review_status = 'published' and is_spam = false;
