import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import CharacterCreatorModal from './CharacterCreatorModal';

vi.mock('../context/LanguageContext', () => ({
    useLanguage: () => ({ language: 'en', t: key => key }),
}));

it('starts the next character with fresh form values after creating one', async () => {
    const onCreate = vi.fn();
    render(<CharacterCreatorModal isOpen onCreate={onCreate} onClose={() => {}} />);
    const fill = (placeholder, value) => fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
    const next = () => fireEvent.click(screen.getByRole('button', { name: 'next' }));

    fill('name_placeholder_en', 'Mia');
    next();
    fill('personality_placeholder', 'Curious');
    fill('add_interest', 'Astronomy');
    fireEvent.keyDown(screen.getByPlaceholderText('add_interest'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: /Witty/ }));
    next();
    next();
    fireEvent.click(screen.getByRole('button', { name: 'Ocean' }));
    fireEvent.click(screen.getByRole('button', { name: 'create_character' }));

    expect(await screen.findByPlaceholderText('name_placeholder_en')).toHaveValue('');
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({
        name: 'Mia', personality: 'Curious', interests: ['Astronomy'],
        style: expect.stringContaining('Clever with humor'), color: 'bg-blue-100 text-blue-800',
    }));
    fill('name_placeholder_en', 'Bea');
    next();
    expect(screen.getByPlaceholderText('personality_placeholder')).toHaveValue('');
    expect(screen.queryByText('Astronomy ×')).not.toBeInTheDocument();
    fill('personality_placeholder', 'Quiet');
    next();
    next();
    expect(screen.getByText('Casual')).toHaveClass('bg-purple-100');
});
