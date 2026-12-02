import { getPcbComponentSizes as queryComponentSizes } from 'eda-copilot-backend/pcb';
import { associatedSchematicPath } from './paths';
import { createPcbLayoutInput } from './layout-input';

type SizeResponse = { content?: string; error?: string };

export async function getPcbComponentSizes(
    pcbPath: string,
    designators?: string[] | null,
    includeAll?: boolean | null,
) {
    const schematicPath = await associatedSchematicPath(pcbPath);
    const input = await createPcbLayoutInput(pcbPath, schematicPath);
    const requested = designators?.map(item => item.trim()).filter(Boolean);
    if (requested?.length) {
        const known = input.circuit.components.map(component => component.designator);
        const knownUpper = new Set(known.map(item => item.toUpperCase()));
        const missing = requested.filter(item => !knownUpper.has(item.toUpperCase()));
        if (missing.length) {
            const examples = known.slice(0, 5).join(', ');
            throw new Error(
                `unknown designator(s) for ${pcbPath}: ${missing.join(', ')}. `
                + `Valid designators include: ${examples || '(none)'}.`,
            );
        }
    }
    const response = await queryComponentSizes({
        ...input,
        designators: designators ? requested : designators,
        includeAll,
    }) as SizeResponse;
    if (response.error) throw new Error(response.error);
    return response.content || 'component_sizes\nselected: 0';
}
