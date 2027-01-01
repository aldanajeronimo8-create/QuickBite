import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, ArrowRight, HeartPulse, LogOut, Link2, RefreshCw, Users, WalletCards } from 'lucide-react';
import { QuickBiteLogo } from '../components/brand/QuickBiteLogo';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { requireSupabaseClient } from '../../lib/supabase';
import { useStudentContextStore, type ActingStudent } from '../../store/studentContextStore';
import { UserThemePreference } from '../components/UserThemePreference';
import { useAuthStore } from '../../store/authStore';

interface LinkedStudent { id: string; student_user_id: string; relationship: string | null; active: boolean; created_at: string; student?: ActingStudent | null; }
function getLinkErrorMessage(error: unknown) {
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : null;
  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : [value?.message, value?.details, value?.hint, value?.code].filter((part): part is string => typeof part === 'string' && Boolean(part)).join(' ');
  if (/student_parent_limit_reached/i.test(message)) return 'Este estudiante ya tiene el máximo de 2 padres o acudientes vinculados.';
  if (/parent_child_limit_reached/i.test(message)) return 'Tu cuenta ya tiene el máximo de 4 estudiantes vinculados.';
  if (/invalid_or_expired_student_code|student_code_not_found|invalid_student_code/i.test(message)) return 'El código no es válido o venció. Pídele al estudiante un código vigente o solicita a la administración que lo genere de nuevo.';
  if (/parent_role_required/i.test(message)) return 'Esta cuenta no está habilitada como padre/acudiente. Cierra sesión e ingresa con una cuenta de padre.';
  if (/invalid_relationship/i.test(message)) return 'Selecciona una relación familiar válida e inténtalo de nuevo.';
  if (/student_not_linked/i.test(message)) return 'Ese estudiante ya no está vinculado a tu cuenta. Actualiza la lista.';
  if (/invalid_family_link|cannot_link_self/i.test(message)) return 'No puedes vincular tu cuenta como si fuera la del estudiante.';
  if (/not_authorized|permission denied|row-level security|42501/i.test(message)) return 'No se pudo autorizar la operación con esta sesión. Vuelve a iniciar sesión y comprueba que la cuenta esté activa.';
  if (/failed to fetch|network|timeout|timed out/i.test(message)) return 'No se pudo conectar con Ritena. Comprueba tu conexión y actualiza la lista antes de volver a intentarlo.';
  return message || 'No se pudo completar la operación.';
}
export function ParentFamilyPage() {
  const navigate = useNavigate(); const signOut = useAuthStore((state) => state.signOut); const setActiveStudent = useStudentContextStore((state) => state.setActiveStudent); const clearActiveStudent = useStudentContextStore((state) => state.clearActiveStudent); const activeStudent = useStudentContextStore((state) => state.activeStudent);
  const [code, setCode] = useState(''); const [relationship, setRelationship] = useState('Acudiente'); const [students, setStudents] = useState<LinkedStudent[]>([]); const [loading, setLoading] = useState(true); const [saving, setSaving] = useState(false); const [enteringStudentId, setEnteringStudentId] = useState<string | null>(null);
  const load = useCallback(async () => { const client = requireSupabaseClient(); const { data: session, error: sessionError } = await client.auth.getSession(); if (sessionError) throw sessionError; if (!session.session?.user) { navigate('/'); return; } const { data, error } = await client.from('parent_student_links').select('id,student_user_id,relationship,active,created_at,student:profiles!parent_student_links_student_user_id_fkey(id,full_name,email,grade,ti)').eq('parent_user_id', session.session.user.id).eq('active', true).order('created_at', { ascending: false }); if (error) throw error; setStudents((data ?? []) as unknown as LinkedStudent[]); }, [navigate]);
  useEffect(() => { void load().catch((error) => toast.error(getLinkErrorMessage(error))).finally(() => setLoading(false)); }, [load]);
  const link = async () => {
    const normalized = code.trim().toUpperCase().replace(/\s+/g, '');
    if (!normalized) return toast.error('Ingresa el código del estudiante.');
    if (students.length >= 4) return toast.error('Has alcanzado el máximo de 4 estudiantes vinculados.');
    setSaving(true);
    let committed = false;
    try {
      const client = requireSupabaseClient();
      const { data: created, error } = await client.rpc('link_parent_to_student', {
        p_student_code: normalized,
        p_relationship: relationship,
      });
      if (error) throw error;
      if (!created?.id || !created?.student_user_id) {
        throw new Error('Supabase no devolvió el identificador del vínculo creado.');
      }
      committed = true;
      const { data: saved, error: verifyError } = await client
        .from('parent_student_links')
        .select('id,parent_user_id,student_user_id,relationship,active')
        .eq('id', created.id)
        .maybeSingle();
      if (verifyError) throw new Error('El vínculo se creó, pero no se pudo comprobar su lectura: ' + verifyError.message);
      if (!saved || saved.parent_user_id !== created.parent_user_id ||
          saved.student_user_id !== created.student_user_id || saved.relationship !== relationship || saved.active !== true) {
        throw new Error('El vínculo guardado no coincide con los datos enviados.');
      }
      setCode('');
      await load();
      toast.success('Vínculo familiar creado y verificado en Supabase.');
    } catch (error) {
      if (committed) {
        setCode('');
        toast.warning('Supabase recibió el vínculo, pero no se pudo verificar completamente. Actualiza la lista antes de volver a intentarlo. ' + getLinkErrorMessage(error));
        void load().catch((loadError) => toast.error(getLinkErrorMessage(loadError)));
      } else {
        toast.error(getLinkErrorMessage(error));
      }
    } finally {
      setSaving(false);
    }
  };
  const openStudentSection = async (student: ActingStudent, path: string) => {
    if (enteringStudentId) return;
    setEnteringStudentId(student.id);
    try {
      const { data, error } = await requireSupabaseClient().rpc('set_parent_active_student', { p_student_user_id: student.id });
      if (error) throw error;
      if (data !== student.id) throw new Error('No se pudo activar el estudiante seleccionado.');
      setActiveStudent(student);
      navigate(path);
    } catch (error) {
      toast.error(getLinkErrorMessage(error));
    } finally {
      setEnteringStudentId(null);
    }
  };
  const enterStudent = async (student: ActingStudent) => { if (enteringStudentId) return; setEnteringStudentId(student.id); try { const { data, error } = await requireSupabaseClient().rpc('set_parent_active_student', { p_student_user_id: student.id }); if (error) throw error; if (data !== student.id) throw new Error('No se pudo activar el estudiante seleccionado.'); setActiveStudent(student); toast.success(`Entraste al entorno de ${student.full_name}.`); navigate('/menu'); } catch (error) { toast.error(getLinkErrorMessage(error)); } finally { setEnteringStudentId(null); } };
  const returnToParent = async () => { try { const { error } = await requireSupabaseClient().rpc('clear_parent_active_student'); if (error) throw error; clearActiveStudent(); navigate('/parent/family'); } catch (error) { toast.error(getLinkErrorMessage(error)); } };
  const logout = async () => {
    try {
      await requireSupabaseClient().rpc('clear_parent_active_student');
    } catch {
      // Clearing the delegated student is best-effort; it must not block logout.
    }
    clearActiveStudent();
    await signOut();
    navigate('/login');
  }; const parentLimitReached = students.length >= 4;
  return <div className="qb-page min-h-screen p-5 sm:p-8"><div className="mx-auto max-w-3xl space-y-6"><header className="flex items-center justify-between"><div><QuickBiteLogo className="mb-2 h-10 w-10 rounded-xl" alt="Ritena Family" /><p className="text-xs font-black uppercase tracking-[.2em] text-blue-700">Ritena Family</p><h1 className="mt-1 text-3xl font-black qb-text">Mi familia</h1><p className="mt-1 text-sm qb-text-secondary">Vincula los perfiles de tus estudiantes y administra su experiencia desde tu cuenta.</p></div><div className="flex items-center gap-2"><Button variant="outline" onClick={() => void returnToParent()} disabled={!activeStudent}>Panel padre</Button><button type="button" onClick={() => void logout()} className="rounded-full qb-surface p-3 shadow-sm" aria-label="Cerrar sesión"><LogOut className="h-4 w-4"/></button></div></header><UserThemePreference showControl /><section className="qb-surface rounded-[2rem] p-6 shadow-xl"><div className="flex items-start gap-3"><Link2 className="mt-1 h-5 w-5 text-blue-700"/><div><h2 className="font-black qb-text">Vincular estudiante</h2><p className="mt-1 text-sm qb-text-secondary">El estudiante debe darte su código desde Ritena. El vínculo permite administrar su experiencia desde tu cuenta, sin cerrar tu sesión de padre.</p></div></div><div className="mt-4 flex flex-wrap gap-2 text-xs font-bold"><span className={`rounded-full px-3 py-1 ${parentLimitReached ? 'bg-rose-100 text-rose-700' : 'bg-blue-50 text-blue-700'}`}>Estudiantes vinculados: {students.length}/4</span><span className="rounded-full bg-slate-100 px-3 py-1 text-slate-600">Cada estudiante puede tener hasta 2 padres/acudientes</span></div>{parentLimitReached && <div className="mt-4 flex items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 p-3 text-sm font-semibold text-rose-700"><AlertCircle className="h-4 w-4"/>Ya alcanzaste el máximo de 4 estudiantes.</div>}<div className="mt-5 grid gap-3 sm:grid-cols-[1fr_180px_auto]"><Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/\s+/g, ''))} placeholder="Código del estudiante" maxLength={32} disabled={parentLimitReached}/><select aria-label="Relación con el estudiante" value={relationship} onChange={(e) => setRelationship(e.target.value)} disabled={parentLimitReached} className="h-10 rounded-md border border-[var(--qb-border)] bg-[var(--qb-surface)] px-3 text-sm qb-text disabled:opacity-50"><option value="Padre">Padre</option><option value="Madre">Madre</option><option value="Acudiente">Acudiente</option><option value="Tutor legal">Tutor legal</option><option value="Abuelo/a">Abuelo/a</option><option value="Tío/a">Tío/a</option><option value="Hermano/a">Hermano/a</option><option value="Familiar">Familiar</option><option value="Otro">Otro</option></select><Button type="button" onClick={() => void link()} disabled={saving || parentLimitReached} className="bg-blue-600 font-black text-white hover:bg-blue-700">{saving ? 'Vinculando…' : 'Vincular'}</Button></div></section><section className="rounded-[2rem] border border-emerald-200 bg-emerald-50/70 p-6 shadow-xl backdrop-blur-xl dark:border-emerald-300/20 dark:bg-emerald-500/10"><div className="flex flex-wrap items-center justify-between gap-4"><div className="flex items-start gap-3"><HeartPulse className="mt-1 h-6 w-6 text-emerald-700 dark:text-emerald-300"/><div><h2 className="font-black text-emerald-950 dark:text-emerald-50">Alimentación y bienestar</h2><p className="mt-1 text-sm text-emerald-900/70 dark:text-emerald-100/75">Bloquea alimentos, consulta información nutricional y controla el gasto del estudiante.</p></div></div>{activeStudent ? <div className="flex flex-wrap gap-2"><Button type="button" onClick={() => navigate('/parent/food-controls')} className="bg-emerald-600 font-black text-white hover:bg-emerald-700"><HeartPulse className="mr-2 h-4 w-4"/>Alimentos</Button><Button type="button" onClick={() => navigate('/parent/wellbeing')} className="bg-blue-600 font-black text-white hover:bg-blue-700"><WalletCards className="mr-2 h-4 w-4"/>Bienestar y gasto</Button></div> : <p className="text-xs font-bold text-emerald-800 dark:text-emerald-200">Entra primero al perfil de un estudiante para administrar estas opciones.</p>}</div></section><section className="qb-surface rounded-[2rem] p-6 shadow-xl"><div className="flex items-center justify-between"><div><h2 className="font-black qb-text">Estudiantes vinculados</h2><p className="text-sm qb-text-secondary">Selecciona un estudiante para entrar a su experiencia.</p></div><button type="button" onClick={() => void load()} className="rounded-full bg-slate-100 p-3 dark:bg-slate-800" aria-label="Actualizar"><RefreshCw className="h-4 w-4"/></button></div>{loading ? <p className="mt-5 text-sm qb-text-secondary">Cargando…</p> : students.length === 0 ? <div className="mt-5 rounded-2xl bg-slate-50 p-6 text-center dark:bg-slate-900/60"><Users className="mx-auto h-8 w-8 text-slate-400"/><p className="mt-2 font-bold qb-text">Aún no tienes estudiantes vinculados.</p></div> : <div className="mt-5 grid gap-3">{students.map((linkRow) => <article key={linkRow.id} className={`rounded-2xl border p-4 ${activeStudent?.id === linkRow.student_user_id ? 'border-blue-300 bg-blue-50/60 dark:border-blue-300/20 dark:bg-blue-500/10' : 'qb-border qb-surface'}`}><div className="flex items-center justify-between gap-4"><div><p className="font-black qb-text">{linkRow.student?.full_name ?? 'Estudiante'}</p><p className="mt-1 text-sm qb-text-secondary">{linkRow.student?.email ?? ''}{linkRow.student?.grade ? ` · ${linkRow.student.grade}` : ''}</p><span className="mt-2 inline-block rounded-full bg-blue-50 px-3 py-1 text-xs font-bold text-blue-700 dark:bg-blue-500/10 dark:text-blue-200">{linkRow.relationship ?? 'Acudiente'}</span></div><div className="flex flex-wrap justify-end gap-2"><Button type="button" variant="outline" disabled={!linkRow.student} onClick={() => { if (!linkRow.student) return; void openStudentSection(linkRow.student, '/parent/food-controls'); }} className="font-bold">Alimentación</Button><Button type="button" variant="outline" disabled={!linkRow.student} onClick={() => { if (!linkRow.student) return; void openStudentSection(linkRow.student, '/parent/wellbeing'); }} className="font-bold">Gasto</Button><Button type="button" onClick={() => linkRow.student && void enterStudent(linkRow.student)} disabled={!linkRow.student || enteringStudentId === linkRow.student_user_id} className="shrink-0 bg-emerald-600 font-black text-white hover:bg-emerald-700"><ArrowRight className="mr-2 h-4 w-4"/>{enteringStudentId === linkRow.student_user_id ? 'Entrando…' : 'Entrar'}</Button></div></div></article>)}</div>}</section></div></div>;
}