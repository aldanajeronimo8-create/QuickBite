import { useState } from 'react';
import { ArrowLeft, Eye, EyeOff, Mail, Lock, User, Users, KeyRound } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { requireSupabaseClient, setAuthContext } from '../../lib/supabase';
import { getProfile } from '../../repositories/quickbiteRepository';
import { canAccessParent } from '../../lib/access';
import { useAuthStore } from '../../store/authStore';
import { QuickBiteLogo } from '../components/brand/QuickBiteLogo';

const RELATIONSHIP_OPTIONS = [
  { value: 'Padre', label: 'Padre', description: 'Padre del estudiante' },
  { value: 'Madre', label: 'Madre', description: 'Madre del estudiante' },
  { value: 'Acudiente', label: 'Acudiente', description: 'Responsable autorizado del estudiante' },
  { value: 'Tutor legal', label: 'Tutor legal', description: 'Tutor o representante legal' },
  { value: 'Abuelo/a', label: 'Abuelo/a', description: 'Abuelo o abuela' },
  { value: 'Tío/a', label: 'Tío/a', description: 'Tío o tía' },
  { value: 'Hermano/a', label: 'Hermano/a', description: 'Hermano o hermana mayor' },
  { value: 'Familiar', label: 'Otro familiar', description: 'Otro familiar cercano' },
  { value: 'Otro', label: 'Otra relación', description: 'Otra persona autorizada' },
] as const;

export function ParentRegisterPage() {
  const navigate = useNavigate();
  const [form, setForm] = useState({ name: '', email: '', password: '', confirmPassword: '', studentCode: '', relationship: 'Padre' });
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [creating, setCreating] = useState(false);
  const [pendingCompletion, setPendingCompletion] = useState(false);
  const [error, setError] = useState('');
  const enterParentFamily = async () => {
    const client = requireSupabaseClient();
    const [{ data: userData, error: userError }, { data: sessionData, error: sessionError }] = await Promise.all([
      client.auth.getUser(),
      client.auth.getSession(),
    ]);
    if (userError) throw userError;
    if (sessionError) throw sessionError;
    if (!userData.user || !sessionData.session) throw new Error('La sesión de padre no está disponible. Inicia sesión nuevamente.');

    const profile = await getProfile(userData.user.id);
    if (!profile || !profile.active || !canAccessParent(profile.role)) {
      throw new Error('No se pudo validar el perfil activo de Padre de Familia.');
    }

    useAuthStore.setState({
      user: profile,
      session: { token: sessionData.session.access_token },
      loading: false,
    });
    navigate('/parent/family');
  };

  const set = (field: keyof typeof form, value: string) => {
    setForm((current) => ({ ...current, [field]: value }));
    setError('');
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const normalizedCode = form.studentCode.trim().toUpperCase();
    if (!/^QB-(?:[A-F0-9]{8}|[A-F0-9]{16})$/.test(normalizedCode)) return setError('El código debe tener 16 caracteres; también se aceptan códigos anteriores de 8 caracteres.');
    if (!form.name.trim() || form.name.trim().length < 3) return setError('Ingresa tu nombre completo.');
    if (!/^\S+@\S+\.\S+$/.test(form.email.trim())) return setError('Ingresa un correo válido.');
    if (form.password.length < 6) return setError('La contraseña debe tener mínimo 6 caracteres.');
    if (form.password !== form.confirmPassword) return setError('Las contraseñas no coinciden.');
    if (!RELATIONSHIP_OPTIONS.some((option) => option.value === form.relationship)) return setError('Selecciona una relación válida con el estudiante.');
    setCreating(true);
    let authenticatedAfterSignup = false;
    try {
      const client = requireSupabaseClient();
      setAuthContext('user');
      const email = form.email.trim().toLowerCase();
      const code = normalizedCode;

      if (pendingCompletion) {
        const { error: completionError } = await client.rpc('complete_parent_registration', {
          p_student_code: code,
          p_relationship: form.relationship,
        });
        if (completionError) throw completionError;

        await enterParentFamily();
        toast.success('¡Vinculación completada correctamente!');
        return;
      }

      const { data, error: signUpError } = await client.auth.signUp({
        email,
        password: form.password,
        options: {
          data: {
            full_name: form.name.trim(),
            role: 'parent',
          },
        },
      });
      if (signUpError) throw signUpError;
      if (!data.user) throw new Error('Supabase no devolvió el usuario creado.');

      if (!data.session) {
        toast.success('Cuenta creada. Confirma tu correo y luego inicia sesión como Padre de Familia; te pediremos el código para completar la vinculación.', { duration: 10000 });
        navigate('/login?preview_role=parent');
        return;
      }

      authenticatedAfterSignup = true;
      const { error: completeError } = await client.rpc('complete_parent_registration', { p_student_code: code, p_relationship: form.relationship });
      if (completeError) throw completeError;
      await enterParentFamily();
      toast.success('¡Cuenta creada y estudiante vinculado correctamente!');
    } catch (err) {
      const raw = err instanceof Error ? err.message : err && typeof err === 'object' && 'message' in err && typeof err.message === 'string' ? err.message : 'No fue posible crear la cuenta.';
      const lower = raw.toLowerCase();
      if (lower.includes('invalid_or_expired_student_code')) {
        setPendingCompletion(true);
        setError('El código no es válido, ya fue utilizado o expiró. Ingresa un código vigente del estudiante para completar la vinculación sin crear otra cuenta.');
        return;
      }
      if (authenticatedAfterSignup || pendingCompletion) {
        await requireSupabaseClient().auth.signOut();
        setPendingCompletion(false);
      }
      const message = lower.includes('parent_profile_role_conflict')
        ? 'Esta cuenta ya tiene un tipo de perfil incompatible con el registro de padre. Inicia sesión con la cuenta correcta o contacta al administrador.'
        : lower.includes('student_parent_limit_reached')
          ? 'Este estudiante ya tiene el máximo de acudientes vinculados.'
          : lower.includes('parent_child_limit_reached')
            ? 'Esta cuenta ya tiene el máximo de estudiantes vinculados.'
            : lower.includes('invalid_relationship')
              ? 'Selecciona una relación válida con el estudiante.'
              : raw;
      setError(message);
    } finally { setCreating(false); }
  };

  return (
    <div className="min-h-screen bg-[radial-gradient(circle_at_top_right,_rgba(37,99,235,.16),_transparent_40%),#f5f8f7] p-5 text-slate-900 sm:p-8">
      <div className="mx-auto flex min-h-[90vh] max-w-lg items-center justify-center">
        <section className="w-full rounded-[2rem] bg-white/85 p-7 shadow-2xl backdrop-blur-2xl sm:p-9">
          <Link to="/login" className="inline-flex items-center gap-2 rounded-full bg-white px-4 py-2 text-sm font-bold shadow-sm">
            <ArrowLeft className="h-4 w-4" />Volver a iniciar sesión
          </Link>
          <div className="mt-6 text-center">
            <QuickBiteLogo className="mx-auto mb-3 h-16 w-16 rounded-3xl" alt="Ritena Family" />
            <Users className="mx-auto h-10 w-10 text-blue-700" />
            <h1 className="mt-3 text-3xl font-black">Cuenta de Padre de Familia</h1>
            <p className="mt-2 text-sm text-slate-600">Vincula la cuenta con el estudiante usando su código y define tu relación.</p>
          </div>

          <form onSubmit={submit} className="mt-7 space-y-4">
            <div>
              <Label className="mb-1 block text-sm">Código del estudiante</Label>
              <div className="relative">
                <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <Input value={form.studentCode} onChange={(e) => set('studentCode', e.target.value.toUpperCase())} placeholder="QB-XXXXXXXXXXXXXXXX" className="pl-9 font-mono tracking-wider" autoComplete="off" maxLength={19} />
              </div>
              <p className="mt-2 text-xs text-slate-500">{pendingCompletion
                ? 'Tu cuenta ya fue creada. Corrige el código aquí; no vuelvas a registrarte.'
                : 'Los códigos nuevos tienen 16 caracteres; los códigos anteriores de 8 caracteres siguen funcionando hasta vencer o ser usados. El código se comprobará y consumirá de forma segura al completar la vinculación.'}</p>
            </div>

            <Field label="Nombre completo" value={form.name} onChange={(v) => set('name', v)} placeholder="Tu nombre completo" icon={<User className="h-4 w-4" />} />
            <Field label="Correo electrónico" value={form.email} onChange={(v) => set('email', v)} placeholder="tu@correo.com" type="email" icon={<Mail className="h-4 w-4" />} />

            <div>
              <Label htmlFor="parent-relationship" className="mb-1 block text-sm text-slate-700">Relación con el estudiante</Label>
              <div className="relative">
                <Users className="pointer-events-none absolute left-3 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <select
                  id="parent-relationship"
                  value={form.relationship}
                  onChange={(event) => set('relationship', event.target.value)}
                  className="w-full appearance-none rounded-md border border-slate-200 bg-white px-3 py-2 pl-9 pr-10 text-sm shadow-sm outline-none transition focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
                >
                  {RELATIONSHIP_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">▼</span>
              </div>
              <p className="mt-1 text-xs text-slate-500">{RELATIONSHIP_OPTIONS.find((option) => option.value === form.relationship)?.description}</p>
            </div>

            <PasswordField label="Contraseña" value={form.password} visible={showPassword} onToggle={() => setShowPassword(!showPassword)} onChange={(v) => set('password', v)} />
            <PasswordField label="Confirmar contraseña" value={form.confirmPassword} visible={showConfirm} onToggle={() => setShowConfirm(!showConfirm)} onChange={(v) => set('confirmPassword', v)} />

            {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm font-semibold text-red-700">{error}</p>}
            <Button type="submit" disabled={creating} className="w-full rounded-xl bg-blue-600 py-6 font-black text-white hover:bg-blue-700 disabled:opacity-50">
              {creating ? (pendingCompletion ? 'Completando vinculación…' : 'Creando cuenta…') : (pendingCompletion ? 'Reintentar vinculación' : 'Crear cuenta de Padre de Familia')}
            </Button>
          </form>
        </section>
      </div>
    </div>
  );
}

function Field({ label, icon, value, onChange, placeholder, type = 'text' }: { label: string; icon?: React.ReactNode; value: string; onChange: (value: string) => void; placeholder: string; type?: string }) {
  return <div><Label className="mb-1 block text-sm text-slate-700">{label}</Label><div className="relative">{icon && <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">{icon}</span>}<Input type={type} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} className={icon ? 'pl-9' : ''} /></div></div>;
}

function PasswordField({ label, value, visible, onToggle, onChange }: { label: string; value: string; visible: boolean; onToggle: () => void; onChange: (value: string) => void }) {
  return <div><Label className="mb-1 block text-sm text-slate-700">{label}</Label><div className="relative"><Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400"/><Input type={visible ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} className="pl-9 pr-9"/><button type="button" onClick={onToggle} className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400">{visible ? <EyeOff className="h-4 w-4"/> : <Eye className="h-4 w-4"/>}</button></div></div>;
}
