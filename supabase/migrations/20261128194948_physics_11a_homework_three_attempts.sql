-- Scope matches src/lib/onlineHomeworkTopics.ts. The same assignments back both tabs.
CREATE OR REPLACE FUNCTION public.online_homework_task_attempt_limit(p_topic_id uuid)
RETURNS integer
LANGUAGE sql IMMUTABLE
SET search_path TO ''
AS $policy$
  SELECT CASE WHEN p_topic_id = ANY (ARRAY[
    '4e85b7d3-f2c5-4771-ad9b-21deca2fdb25',
    '83e3592a-9b61-439a-b992-de21c455cbbb',
    '39a92adc-d2ff-4909-8096-741d9c6f489f',
    '3eea24e1-71b6-445c-a171-81bfd52eb9ba',
    '58c79984-5b43-4018-abe6-1c684f918c7d',
    '71d01f1f-10eb-4fd7-bf4d-11dab44b6758',
    '274e40ac-61a2-4ca2-8398-a9caf1108334',
    'e04f5d4b-4113-48e3-b8a2-f4e3bb81d82a',
    '937407ba-69ee-49ad-b6c1-ef68c821992c',
    '6ca3d457-e56d-456a-acb6-68d227703c8f',
    'dce0152f-bc4e-46e1-a584-740c0d656963',
    '4313ca01-66e0-4b57-ba90-8a101021f7de',
    '7534c3c9-807b-4b3b-9c95-5bfb7a4af349',
    '9291c579-4312-4c79-87bc-f0401e6f6a99',
    '41e8d88d-dea5-4211-92d7-45562c67fda0',
    '92180e53-f1c3-4225-8446-183624c9e803',
    'cf425489-f771-4cf7-b340-ad2adb2eeccc',
    '601fd0ce-11f1-45f4-8d38-bda5be02d6b9',
    '76c9abd7-7c8e-4dfa-8130-29b8aba8b5a2',
    '3034488d-853e-4800-8e20-a1fcfd71ccde',
    '19a6270a-6530-4fb9-b910-eebcf8395e08',
    'bc2a60e1-5d2f-4590-8ec9-23d8f8f7c608',
    '3034efe9-dac8-4cfd-950a-34b1de9fd749',
    'ff9369f4-3a7c-48c1-8393-f621bdb87ef9',
    '66cff4d6-f694-47fb-b88c-07ce5112c008'
  ]::uuid[]) THEN 3 END;
$policy$;

REVOKE ALL ON FUNCTION public.online_homework_task_attempt_limit(uuid) FROM PUBLIC, anon, authenticated;

-- Serialize answers and solution reveals on their assignment.
CREATE OR REPLACE FUNCTION public.answer_topic_task(p_topic_id uuid, p_item_id uuid, p_answer_raw text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_sa_id    uuid;
  v_task     record;
  v_closed   text;
  v_shown    timestamptz;
  v_norm     text;
  v_correct  boolean;
  v_attempts integer;
  v_points   integer;
  v_limit    integer := public.online_homework_task_attempt_limit(p_topic_id);
BEGIN
  SELECT tvsa.id INTO v_sa_id
  FROM public.test_variant_assignments tva
  JOIN public.test_variant_student_assignments tvsa ON tvsa.assignment_id = tva.id
  JOIN public.students s ON s.id = tvsa.student_id
  JOIN public.test_variant_items tvi ON tvi.variant_id = tva.variant_id AND tvi.id = p_item_id
  WHERE tva.topic_id = p_topic_id
    AND s.profile_id = auth.uid()
    AND tvsa.status <> 'cancelled'
    AND public.course_student_can_see_topic(p_topic_id)
  FOR UPDATE OF tvsa;

  IF v_sa_id IS NULL THEN
    RAISE EXCEPTION 'ACCESS_DENIED: task not found for this student';
  END IF;

  SELECT ct.answer_html, ct.partial_type, tvi.points, ct.answer_spec,
         public.variant_answer_is_auto_checkable(ct.answer_html, ct.partial_type) AS auto_ok
  INTO v_task
  FROM public.test_variant_items tvi
  JOIN public.catalog_tasks ct ON ct.id = tvi.task_id
  WHERE tvi.id = p_item_id;

  IF NOT v_task.auto_ok THEN
    RAISE EXCEPTION 'NOT_AUTO_CHECKABLE: this task is closed by self-check after the solution is shown';
  END IF;

  SELECT closed_by, solution_shown_at, attempts_count INTO v_closed, v_shown, v_attempts
  FROM public.test_variant_answers
  WHERE student_assignment_id = v_sa_id AND variant_item_id = p_item_id;

  IF v_closed IS NOT NULL THEN
    RAISE EXCEPTION 'ALREADY_SOLVED: task is already closed';
  END IF;

  -- После подсмотренного разбора ответ не засчитывается «по ответу»: задача
  -- закрывается отметкой «Разобрал» (§176).
  IF v_shown IS NOT NULL THEN
    RAISE EXCEPTION 'SOLUTION_SHOWN: answer after solution is self-check';
  END IF;

  IF v_limit IS NOT NULL AND COALESCE(v_attempts, 0) >= v_limit THEN
    RAISE EXCEPTION 'ATTEMPT_LIMIT_REACHED: no attempts remaining';
  END IF;

  UPDATE public.test_variant_student_assignments
  SET status     = CASE WHEN status = 'not_started' THEN 'in_progress' ELSE status END,
      started_at = COALESCE(started_at, now()),
      updated_at = now()
  WHERE id = v_sa_id;

  v_norm := public.normalize_variant_answer(p_answer_raw);

  v_correct := CASE WHEN v_task.answer_spec IS NOT NULL /* §269 */
    THEN COALESCE(public.catalog_answer_spec_verdict(v_task.answer_spec, p_answer_raw), false)
    ELSE COALESCE(
      public.variant_answer_verdict(
        public.normalize_variant_answer(public.strip_html_simple(v_task.answer_html)),
        v_norm),
      false) END;

  v_points := CASE WHEN v_correct THEN COALESCE(v_task.points, 1) ELSE 0 END;

  INSERT INTO public.test_variant_answers (
    student_assignment_id, variant_item_id, answer_raw, answer_normalized,
    is_correct, points_earned, points_max, attempts_count, closed_by,
    grading_status, first_answered_at, last_changed_at
  ) VALUES (
    v_sa_id, p_item_id, p_answer_raw, v_norm,
    v_correct, v_points, COALESCE(v_task.points, 1), 1,
    CASE WHEN v_correct THEN 'auto' END,
    'auto_graded', now(), now()
  )
  ON CONFLICT (student_assignment_id, variant_item_id) DO UPDATE
    SET answer_raw        = EXCLUDED.answer_raw,
        answer_normalized = EXCLUDED.answer_normalized,
        is_correct        = EXCLUDED.is_correct,
        points_earned     = EXCLUDED.points_earned,
        points_max        = EXCLUDED.points_max,
        attempts_count    = public.test_variant_answers.attempts_count + 1,
        closed_by         = EXCLUDED.closed_by,
        grading_status    = 'auto_graded',
        last_changed_at   = now()
  RETURNING attempts_count INTO v_attempts;

  RETURN jsonb_build_object(
    'is_correct',     v_correct,
    'attempts_count', v_attempts,
    'solved',         (SELECT count(*) FROM public.test_variant_answers a
                        WHERE a.student_assignment_id = v_sa_id AND a.closed_by IS NOT NULL),
    'total',          (SELECT count(*) FROM public.test_variant_items i
                        JOIN public.test_variant_student_assignments x ON x.id = v_sa_id
                       WHERE i.variant_id = x.variant_id)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.reveal_topic_task_solution(p_topic_id uuid, p_item_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_sa_id    uuid;
  v_task     record;
  v_correct  boolean;
  v_attempts integer;
  v_shown    timestamptz;
  v_limit    integer := public.online_homework_task_attempt_limit(p_topic_id);
BEGIN
  SELECT tvsa.id INTO v_sa_id
  FROM public.test_variant_assignments tva
  JOIN public.test_variant_student_assignments tvsa ON tvsa.assignment_id = tva.id
  JOIN public.students s ON s.id = tvsa.student_id
  JOIN public.test_variant_items tvi ON tvi.variant_id = tva.variant_id AND tvi.id = p_item_id
  WHERE tva.topic_id = p_topic_id
    AND s.profile_id = auth.uid()
    AND tvsa.status <> 'cancelled'
    AND public.course_student_can_see_topic(p_topic_id)
  FOR UPDATE OF tvsa;

  IF v_sa_id IS NULL THEN
    RAISE EXCEPTION 'ACCESS_DENIED: task not found for this student';
  END IF;

  SELECT ct.answer_html, ct.solution_html, ct.solution_plan_html,
         public.variant_answer_is_auto_checkable(ct.answer_html, ct.partial_type) AS auto_ok
  INTO v_task
  FROM public.test_variant_items tvi
  JOIN public.catalog_tasks ct ON ct.id = tvi.task_id
  WHERE tvi.id = p_item_id;

  SELECT is_correct, attempts_count, solution_shown_at
  INTO v_correct, v_attempts, v_shown
  FROM public.test_variant_answers
  WHERE student_assignment_id = v_sa_id AND variant_item_id = p_item_id;

  -- Preserve access to solutions that were shown under the previous rule.
  IF v_task.auto_ok AND v_shown IS NULL AND NOT COALESCE(v_correct, false)
     AND COALESCE(v_attempts, 0) < COALESCE(v_limit, 1) THEN
    IF v_limit IS NOT NULL THEN
      RAISE EXCEPTION 'SOLUTION_ATTEMPTS_REQUIRED: solve the task or use all attempts';
    END IF;
    RAISE EXCEPTION 'NOT_ATTEMPTED_YET: solution opens after the first attempt';
  END IF;

  INSERT INTO public.test_variant_answers (
    student_assignment_id, variant_item_id, answer_raw, answer_normalized,
    grading_status, solution_shown_at, first_answered_at, last_changed_at
  ) VALUES (
    v_sa_id, p_item_id, '', '', 'not_answered', now(), now(), now()
  )
  ON CONFLICT (student_assignment_id, variant_item_id) DO UPDATE
    SET solution_shown_at = COALESCE(public.test_variant_answers.solution_shown_at, now()),
        last_changed_at   = now();

  RETURN jsonb_build_object(
    'solution_html',      v_task.solution_html,
    'solution_plan_html', v_task.solution_plan_html,
    'answer_html',        v_task.answer_html
  );
END;
$function$;
