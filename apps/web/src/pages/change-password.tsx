import { zodResolver } from '@hookform/resolvers/zod';
import { passwordSchema, type SessionUser } from '@loja/shared';
import { useForm } from 'react-hook-form';
import { Navigate, useNavigate } from 'react-router';
import { z } from 'zod';
import { AuthFrame } from '@/components/layout/auth-frame.tsx';
import { FullScreenLoader } from '@/components/layout/loader.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Field } from '@/components/ui/field.tsx';
import { Input } from '@/components/ui/input.tsx';
import { api, ApiError, errorMessage } from '@/lib/api.ts';
import { useAuth } from '@/lib/auth.tsx';
import { useToast } from '@/lib/toast.tsx';

const schema = z
  .object({ currentPassword: z.string().min(1, 'Informe a senha atual'), newPassword: passwordSchema, confirm: z.string() })
  .refine((value) => value.newPassword === value.confirm, { path: ['confirm'], message: 'As senhas não conferem' });

export function ChangePasswordPage() {
  const { user, loading, setUser, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const form = useForm<z.infer<typeof schema>>({ resolver: zodResolver(schema), defaultValues: { currentPassword: '', newPassword: '', confirm: '' } });

  if (loading) return <FullScreenLoader />;
  if (!user) return <Navigate to="/login" replace />;

  const submit = form.handleSubmit(async (values) => {
    try {
      const response = await api.post<{ user: SessionUser }>('/api/auth/change-password', {
        currentPassword: values.currentPassword,
        newPassword: values.newPassword,
      });
      setUser(response.user);
      toast.success('Senha alterada');
      navigate('/', { replace: true });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'INVALID_PASSWORD') form.setError('currentPassword', { message: error.message });
      else form.setError('root', { message: errorMessage(error) });
    }
  });

  return (
    <AuthFrame nameAs="p">
      <h1 className="text-lg font-semibold">{user.mustChangePassword ? 'Crie sua senha' : 'Trocar senha'}</h1>
      <p className="mt-1 mb-5 text-sm text-muted">
        {user.mustChangePassword ? 'Por segurança, troque a senha temporária antes de começar.' : 'A nova senha precisa ter pelo menos 8 caracteres.'}
      </p>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        {form.formState.errors.root && (
          <p role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger-text">
            {form.formState.errors.root.message}
          </p>
        )}
        <Field label={user.mustChangePassword ? 'Senha temporária' : 'Senha atual'} error={form.formState.errors.currentPassword?.message}>
          <Input type="password" autoComplete="current-password" autoFocus className="h-11" {...form.register('currentPassword')} />
        </Field>
        <Field label="Nova senha" error={form.formState.errors.newPassword?.message}>
          <Input type="password" autoComplete="new-password" className="h-11" {...form.register('newPassword')} />
        </Field>
        <Field label="Repita a nova senha" error={form.formState.errors.confirm?.message}>
          <Input type="password" autoComplete="new-password" className="h-11" {...form.register('confirm')} />
        </Field>
        <div className="mt-1 flex flex-col gap-2">
          <Button type="submit" variant="primary" size="lg" loading={form.formState.isSubmitting}>
            Salvar senha
          </Button>
          {user.mustChangePassword ? (
            <Button variant="ghost" onClick={() => logout().then(() => navigate('/login', { replace: true }))}>
              Sair
            </Button>
          ) : (
            <Button variant="ghost" onClick={() => navigate(-1)}>
              Voltar
            </Button>
          )}
        </div>
      </form>
    </AuthFrame>
  );
}
